import {numpy as np, lax, jit, valueAndGrad, init, defaultDevice, getWebGPUDevice} from '../vendor/jax/index.js';
import {Trainer, pack, unpack} from '../browser_fit/trainer.js';

export const GPU_RECIPE = 'compact-webgpu-jax-1';

function causalFir(x, h) {
  const length = x.shape[1];
  const result = lax.conv(x.reshape([x.shape[0], 1, length]),
    np.flip(h).reshape([1, 1, h.shape[0]]), [1], [[h.shape[0] - 1, 0]]);
  return result.reshape([result.shape[0], length]);
}

function interpolate(x) {
  const batch = x.shape[0];
  const previous = np.pad(x.ref.slice([], [0, x.shape[1] - 1]), [[0, 0], [1, 0]]);
  const delta = x.ref.sub(previous.ref);
  return np.stack([previous.ref, previous.ref.add(delta.ref.div(3)),
    previous.add(delta.mul(2 / 3)), x], 2).reshape([batch, -1]);
}

function curve(x, logs) {
  const positive = x.ref.greaterEqual(0);
  const coefficients = np.exp(logs);
  const amplitude = np.where(positive.ref, coefficients.ref.slice(0), coefficients.ref.slice(1));
  const slope = np.where(positive.ref, coefficients.ref.slice(2), coefficients.slice(3));
  const signed = np.where(positive.ref, x.ref.neg(), x);
  let exponential = np.maximum(slope.mul(signed), -1024).div(1024).add(1);
  for (let i = 0; i < 10; i++) exponential = np.square(exponential);
  return amplitude.mul(np.where(positive, np.subtract(1, exponential.ref), exponential.sub(1)));
}

function fftFir(x, h) {
  const length = x.shape[1];
  let n = 1;
  while (n < length + h.shape[0] - 1) n *= 2;
  const a = np.fft.rfft(np.pad(x, [[0, 0], [0, n - length]]));
  const b = np.fft.rfft(np.pad(h, [[0, n - h.shape[0]]]));
  const real = a.real.ref.mul(b.real.ref).sub(a.imag.ref.mul(b.imag.ref));
  const imag = a.real.mul(b.imag).add(a.imag.mul(b.real));
  return np.fft.irfft({real, imag}).slice([], [0, length]);
}

export function createGraph(parameters, metric, biquad) {
  const mel = Array.from({length: 1025}, () => Array(128).fill(0));
  for (let m = 0; m < 128; m++) {
    for (let j = 0; j < metric.mel[m].indices.length; j++) {
      mel[metric.mel[m].indices[j]][m] = metric.mel[m].weights[j];
    }
  }
  const constants = {
    lpf: np.array(parameters.lpf, {dtype: np.float32}),
    biquad: np.array(Float32Array.from(biquad)),
    window: np.array(metric.window, {dtype: np.float32}),
    mel: np.array(mel, {dtype: np.float32}),
    dct: np.array(metric.dct, {dtype: np.float32}).transpose(),
  };
  function forward(values, input) {
    const raw = np.pad(input.mul(.5), [[0, 0], [0, 3]]);
    const a = curve(interpolate(causalFir(raw.ref, values.ref.slice([0, 32]))), values.ref.slice([304, 308]));
    const b = curve(interpolate(causalFir(raw, values.ref.slice([32, 48]))), values.ref.slice([308, 312]));
    const mixed = a.add(b.mul(values.ref.slice(312)));
    const filtered = causalFir(mixed, constants.lpf.ref);
    const down = filtered.reshape([filtered.shape[0], -1, 4]).slice([], [], 3);
    const shaped = fftFir(down, constants.biquad.ref).mul(parameters.output_gain);
    const post = causalFir(shaped, values.slice([48, 304]));
    return post.slice([], [3]);
  }
  function features(x) {
    const count = x.shape[1], frames = 1 + Math.floor(count / 512);
    const indices = np.arange(frames).reshape([frames, 1]).mul(512)
      .add(np.arange(2048).reshape([1, 2048]));
    const framed = np.take(np.pad(x, [[0, 0], [1024, 1024]]), indices, 1).mul(constants.window.ref);
    const spectrum = np.fft.rfft(framed);
    const power = np.square(spectrum.real).add(np.square(spectrum.imag));
    const db = np.log10(np.maximum(np.matmul(power, constants.mel.ref), 1e-10)).mul(10);
    const floor = db.ref.max([1, 2], {keepdims: true}).sub(80);
    return np.matmul(np.maximum(db, floor), constants.dct.ref);
  }
  const forwardCompiled = jit(forward);
  const featureCompiled = jit(features);
  const lossFunctions = new Map();
  function gradientFor(scoreLength) {
    if (!lossFunctions.has(scoreLength)) {
      lossFunctions.set(scoreLength, jit(valueAndGrad((values, input, targetFeatures) => {
        const output = forward(values, input).slice([], [parameters.context, parameters.context + scoreLength]);
        return np.abs(features(output).sub(targetFeatures)).mean().div(10);
      })));
    }
    return lossFunctions.get(scoreLength);
  }
  return {
    forward: forwardCompiled, features: featureCompiled, gradientFor, featureFn: features,
    dispose() {
      forwardCompiled.dispose(); featureCompiled.dispose();
      for (const f of lossFunctions.values()) f.dispose();
      for (const value of Object.values(constants)) value.dispose();
    },
  };
}

export async function gpuAvailable() {
  const available = await init('webgpu');
  if (!available.includes('webgpu')) throw Error('WebGPU is unavailable in this browser worker. Choose CPU training.');
  defaultDevice('webgpu');
  return getWebGPUDevice();
}

export class GPUTrainer extends Trainer {
  static async create(manifest, metric, biquad, checkpoint) {
    const device = await gpuAvailable();
    const trainer = new GPUTrainer(manifest, metric, biquad, checkpoint);
    trainer.graph = createGraph(trainer.p, metric, biquad);
    trainer.device = device;
    trainer.deviceError = null;
    device.lost.then(info => { trainer.deviceError = Error('GPU device lost: ' + info.message); });
    trainer.backend = 'WebGPU · jax-js 0.1.27 · Float32';
    return trainer;
  }

  async trainBatch(batch) {
    if (this.deviceError) throw this.deviceError;
    const begin = performance.now();
    const x = np.array(batch.flatMap(b => Array.from(b.input)), {shape: [batch.length, batch[0].input.length], dtype: np.float32});
    const target = np.array(batch.flatMap(b => Array.from(b.target)), {shape: [batch.length, batch[0].target.length], dtype: np.float32});
    const targetFeatures = this.graph.features(target);
    const [lossTensor, gradientTensor] = this.graph.gradientFor(batch[0].target.length)(np.array(pack(this.p), {dtype: np.float32}), x, targetFeatures);
    let loss, gradient;
    try {
      [loss, gradient] = await Promise.all([lossTensor.ref.data(), gradientTensor.ref.data()]);
    } finally {
      lossTensor.dispose(); gradientTensor.dispose();
    }
    if (this.deviceError) throw this.deviceError;
    if (!Number.isFinite(loss[0]) || gradient.some(g => !Number.isFinite(g))) throw Error('Nonfinite GPU training value. Last persisted checkpoint retained.');
    // Only the 313 gradients cross to the CPU. Audio, FFTs and backpropagation stay on GPU.
    const norm = Math.hypot(...gradient), clip = Math.min(1, 10 / (norm + 1e-6));
    const values = pack(this.p), at = this.step, k = at + 1;
    for (let i = 0; i < values.length; i++) {
      const g = gradient[i] * clip;
      this.m[i] = .9 * this.m[i] + .1 * g;
      this.v[i] = .999 * this.v[i] + .001 * g * g;
      const rate = 1e-6 + (this.p.learning_rates[i] - 1e-6) * (1 + Math.cos(Math.PI * at / this.manifest.protocol.steps)) / 2;
      values[i] -= rate * (this.m[i] / (1 - .9 ** k)) / (Math.sqrt(this.v[i] / (1 - .999 ** k)) + 1e-8);
    }
    for (let i = 304; i < 312; i++) values[i] = Math.max(-12, Math.min(10, values[i]));
    unpack(this.p, values); this.step = k;
    return {step: k, loss: loss[0], seconds: (performance.now() - begin) / 1000};
  }

  dispose() { this.graph.dispose(); }
}

// ---------------- Two-curve (GPTC v2), 2026-11-21 ----------------
// Same model as browser_lab/two_curve.js (plain 374 parameters). The piecewise-linear curve takes, for each sample,
// the line of its own segment, vc_j + s_j (z - K_j) (exact linear interpolation with linear tails), found by index
// and table lookup (blockIndexPwl; the where()-chain 'segment' form is equivalent and ~4x slower). Recipe 2 (2026-11-29): recipe 1 wrote the curve as a sum of ramps, vc0 + s0 (z - K0) + sum_j (s_j - s_{j-1})
// relu(z - K_j); its large terms cancel in Float32 once z passes the outer knots, as high-gain teachers drive it. At a
// Lukather Mark IV point that put 1-3% errors on the gain, curve-1 and interstage gradients
// (analysis/tone_capture/BROWSER_TRAINER_GRADIENT_FIX_20261129.md; shiftFir below is the second recipe-2 fix).
import {TwoCurveTrainer} from '../browser_fit/two_curve_trainer.js';
import {KNOTS, pack2, unpack2} from '../browser_lab/two_curve.js';
export const GPU_TWO_CURVE_RECIPE = 'two-curve-webgpu-jax-2';

export function createTwoCurveGraph(parameters, metric, biquad, options = {}) {
  const {curve = 'blockindex', interstage = 'concat'} = options;   // other values only for timing/parity experiments
  const base = createGraph({...parameters, lpf: parameters.lpf}, metric, biquad);
  const dk = np.array(Float32Array.from({length: 32}, (_, j) => KNOTS[j + 1] - KNOTS[j]));
  const lpf = np.array(parameters.lpf, {dtype: np.float32}), bq = np.array(Float32Array.from(biquad));
  function rampPwl(z, v) {   // recipe 1's form (cancels in Float32 past the outer knots); experiments only
    const vc = v.ref.sub(v.slice([16, 17]));
    const s = vc.ref.slice([1, 33]).sub(vc.ref.slice([0, 32])).div(dk.ref);
    let y = vc.slice([0, 1]).add(s.ref.slice([0, 1]).mul(z.ref.sub(KNOTS[0])));
    for (let j = 1; j < 32; j++) {
      const last = j === 31;
      const ds = s.ref.slice([j, j + 1]).sub(s.ref.slice([j - 1, j]));
      y = y.add(ds.mul(np.maximum((last ? z : z.ref).sub(KNOTS[j]), 0)));
    }
    s.dispose();
    return y;
  }
  // Block-index curve: each sample's segment j = floor(asinh(z) / 0.21667) + 16 (the knots are sinh(0.21667 (j - 16))
  // to 1.5e-5; clipped to 0..31; a sample within ~1e-5 of a knot may take the neighbouring segment, harmless on a
  // continuous curve), then y = vc_j + s_j (z - K_j) by table lookup. Every BLOCK samples get their own copy of the
  // tables, so the lookups' backward sums ~100 values per entry instead of hundreds of thousands, then the copies sum.
  const BLOCK = 1024, knotTable = np.array(Float32Array.from(KNOTS.slice(0, 32)));
  // Knot edges for the index correction; the outer edges are open so the tails never step out of segments 0 / 31.
  const knotEdges = np.array(Float32Array.from([-Infinity, ...KNOTS.slice(1, 32), Infinity]));
  function blockIndexPwl(z, v) {
    const [b, n] = z.shape, nb = Math.ceil(n / BLOCK);
    const vc = v.ref.sub(v.slice([16, 17]));
    const s = vc.ref.slice([1, 33]).sub(vc.ref.slice([0, 32])).div(dk.ref);
    const copies = np.ones([nb, 1], {dtype: np.float32});
    const vTable = vc.slice([0, 32]).reshape([1, 32]).mul(copies.ref).reshape([-1]);    // [nb * 32]
    const sTable = s.reshape([1, 32]).mul(copies).reshape([-1]);
    const zb = np.pad(z, [[0, 0], [0, nb * BLOCK - n]]).reshape([b, nb, BLOCK]);
    // Estimate from asinh, then one exact step against the stored knots (z >= K_j picks segment j, as twoCurveForward).
    let j = np.clip(np.floor(np.arcsinh(zb.ref).div(0.21667)).add(16), 0, 31);
    const up = np.take(knotEdges.ref, j.ref.add(1).astype(np.int32)), low = np.take(knotEdges.ref, j.ref.astype(np.int32));
    j = np.clip(j.add(zb.ref.greaterEqual(up).astype(np.float32)).sub(zb.ref.less(low).astype(np.float32)), 0, 31);
    const flat = j.ref.add(np.arange(nb).reshape([1, nb, 1]).mul(32)).astype(np.int32);
    const y = np.take(vTable, flat.ref).add(np.take(sTable, flat).mul(zb.sub(np.take(knotTable.ref, j.astype(np.int32)))));
    return y.reshape([b, nb * BLOCK]).slice([], [0, n]);
  }
  function pwl(z, v) {   // 'blockindex' (default since 2026-11-29, ~4x faster per training step), 'segment', 'ramp'
    if (curve === 'ramp') return rampPwl(z, v);
    if (curve === 'blockindex') return blockIndexPwl(z, v);
    const vc = v.ref.sub(v.slice([16, 17]));
    const s = vc.ref.slice([1, 33]).sub(vc.ref.slice([0, 32])).div(dk.ref);
    let y = vc.ref.slice([0, 1]).add(s.ref.slice([0, 1]).mul(z.ref.sub(KNOTS[0])));
    for (let j = 1; j < 32; j++) {
      const line = vc.ref.slice([j, j + 1]).add(s.ref.slice([j, j + 1]).mul(z.ref.sub(KNOTS[j])));
      y = np.where(z.ref.greaterEqual(KNOTS[j]), line, y);
    }
    vc.dispose(); s.dispose(); z.dispose();
    return y;
  }
  // The interstage FIR runs on the 4x-rate signal (4 x 38,440 samples per training window). jax-js 0.1.27's lax.conv
  // returns a wrong kernel gradient once the batch is above one and the signal reaches 65,536 samples (relative
  // error ~1; work/tone_capture/user_lukather_20261129/grad_parity/conv_test.mjs), so recipe 1 trained this FIR on an
  // essentially wrong gradient. Recipe 2 lays the windows end to end (k-1 zeros apart) and runs one batch-1
  // convolution (concatFir), whose gradient is correct: 2e-5 relative to the Float64 CPU gradient at a Lukather point
  // (shiftFir, a sum of shifted copies, 7e-4, same speed). The 1x-rate FIRs (38,440 samples) stay on lax.conv.
  function shiftFir(x, h) {
    const n = x.shape[1], k = h.shape[0];
    let y = x.ref.mul(h.ref.slice([0, 1]));
    for (let j = 1; j < k; j++) y = y.add(np.pad(x.ref.slice([], [0, n - j]), [[0, 0], [j, 0]]).mul(h.ref.slice([j, j + 1])));
    x.dispose(); h.dispose();
    return y;
  }
  function concatFir(x, h) {   // one batch-1 convolution over the windows laid end to end with k-1 zeros between
    const [b, n] = x.shape, k = h.shape[0], m = n + k - 1;
    const joined = np.pad(x, [[0, 0], [k - 1, 0]]).reshape([1, b * m]);
    return causalFir(joined, h).reshape([b, m]).slice([], [k - 1, m]);
  }
  const interFir = interstage === 'conv' ? causalFir : interstage === 'concat' ? concatFir : shiftFir;
  function forward(values, input) {
    const raw = np.pad(input.mul(.5), [[0, 0], [0, 3]]);
    const gi = np.exp(values.ref.slice([370, 372])), go = np.exp(values.ref.slice([372, 374]));
    const z1 = interpolate(causalFir(raw, values.ref.slice([0, 32]))).mul(gi.ref.slice([0, 1]));
    const u1 = pwl(z1, values.ref.slice([304, 337])).mul(go.ref.slice([0, 1]));
    const z2 = interFir(u1, values.ref.slice([32, 48])).mul(gi.slice([1, 2]));
    const u2 = pwl(z2, values.ref.slice([337, 370])).mul(go.slice([1, 2]));
    const filtered = causalFir(u2, lpf.ref);
    const down = filtered.reshape([filtered.shape[0], -1, 4]).slice([], [], 3);
    const shaped = fftFir(down, bq.ref).mul(parameters.output_gain);
    return causalFir(shaped, values.slice([48, 304])).slice([], [3]);
  }
  // Not jit-compiled: jax-js 0.1.27's jit(forward) returns NaN everywhere for this graph (both curve forms, WASM and
  // WebGPU), while jit(valueAndGrad(...)) of the same forward is correct. Run eagerly, it matches twoCurveForward to
  // 2e-7 and still takes tens of milliseconds for a 10 s validation block on WebGPU.
  const lossFunctions = new Map();
  function gradientFor(scoreLength) {
    if (!lossFunctions.has(scoreLength)) {
      lossFunctions.set(scoreLength, jit(valueAndGrad((values, input, targetFeatures) => {
        const output = forward(values, input).slice([], [parameters.context, parameters.context + scoreLength]);
        return np.abs(base.featureFn(output).sub(targetFeatures)).mean().div(10);
      })));
    }
    return lossFunctions.get(scoreLength);
  }
  return {forward, features: base.features, gradientFor,
    dispose() { for (const f of lossFunctions.values()) f.dispose(); dk.dispose(); knotTable.dispose(); knotEdges.dispose(); lpf.dispose(); bq.dispose(); base.dispose(); }};
}

export class GPUTwoCurveTrainer extends TwoCurveTrainer {
  static async create(manifest, metric, biquad, checkpoint) {
    const device = await gpuAvailable();
    const trainer = new GPUTwoCurveTrainer(manifest, metric, biquad, checkpoint);
    trainer.graph = createTwoCurveGraph(trainer.p, metric, biquad); trainer.device = device; trainer.deviceError = null;
    device.lost.then(info => { trainer.deviceError = Error('GPU device lost: ' + info.message); });
    trainer.backend = 'WebGPU · jax-js 0.1.27 · Float32 · two-curve';
    return trainer;
  }
  async gradient(batch) {
    const x = np.array(batch.flatMap(b => Array.from(b.input)), {shape: [batch.length, batch[0].input.length], dtype: np.float32});
    const target = np.array(batch.flatMap(b => Array.from(b.target)), {shape: [batch.length, batch[0].target.length], dtype: np.float32});
    const targetFeatures = this.graph.features(target);
    const [lossTensor, gradientTensor] = this.graph.gradientFor(batch[0].target.length)(np.array(this.gradientPoint(), {dtype: np.float32}), x, targetFeatures);   // x (Adam) or y (schedule-free)
    try { const [loss, gradient] = await Promise.all([lossTensor.ref.data(), gradientTensor.ref.data()]); return {loss: loss[0], gradient}; }
    finally { lossTensor.dispose(); gradientTensor.dispose(); }
  }
  /** Validation forward on the GPU at the current parameters x (the CPU forward took ~2 s per 10 s block). */
  async forwardAsync(input) {
    if (this.deviceError) throw this.deviceError;
    const output = this.graph.forward(np.array(pack2(this.p), {dtype: np.float32}), np.array(Float32Array.from(input), {shape: [1, input.length], dtype: np.float32}));
    return Float64Array.from(await output.data());
  }
  async trainBatch(batch) {
    if (this.deviceError) throw this.deviceError;
    const begin = performance.now(), {loss, gradient} = await this.gradient(batch);
    if (this.deviceError) throw this.deviceError;
    if (!Number.isFinite(loss) || gradient.some(g => !Number.isFinite(g))) throw Error('Nonfinite GPU training value. Last persisted checkpoint retained.');
    if (this.optimizer === 'schedule_free') { this.scheduleFreeUpdate(Array.from(gradient)); return {step: this.step, loss, seconds: (performance.now() - begin) / 1000}; }
    const norm = Math.hypot(...gradient), clip = Math.min(1, 10 / (norm + 1e-6)), values = pack2(this.p), at = this.step, k = at + 1;
    for (let i = 0; i < values.length; i++) {
      const g = gradient[i] * clip; this.m[i] = .9 * this.m[i] + .1 * g; this.v[i] = .999 * this.v[i] + .001 * g * g;
      const rate = 1e-6 + (this.p.learning_rates[i] - 1e-6) * (1 + Math.cos(Math.PI * at / this.manifest.protocol.steps)) / 2;
      values[i] -= rate * (this.m[i] / (1 - .9 ** k)) / (Math.sqrt(this.v[i] / (1 - .999 ** k)) + 1e-8);
    }
    for (let i = 370; i < 374; i++) values[i] = Math.max(-4, Math.min(4, values[i]));
    unpack2(this.p, values); this.step = k;
    return {step: k, loss, seconds: (performance.now() - begin) / 1000};
  }
  dispose() { this.graph.dispose(); }
}

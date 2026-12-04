# Peppercorn website release notes

## Website v0.1.0

### In the web tools

- The editor is ready to connect sooner. The installer shows available firmware versions sooner, and the uploader makes fewer requests at startup.

### In the LTTC trainer

- Fixed WebGPU training errors that could make some captures sound less like the source NAM. WebGPU training and validation also run faster.
- The included guitar recordings now run for 60 seconds each, up from 32 seconds. The trainer uses the extra material to better match the source NAM.
- Start a new run to use the updated trainer. Previously exported LTTC captures still work.

## Before independent website versioning

### In the web editor

- Parameter rows show current home screen knob and Stomp A/B footswitch assignments and let you edit either type.
- Show limits on which block cannot be enabled, such as CPU load or an incompatible capture combination.
- The web editor checks the connected pedal about twice per second while the editor is visible and idle, so knob turns, block toggles, and preset switches appear without clicking Refresh.

### Original web tools

- [Installer](https://sfranjou.com/gp50/installer/): builds the firmware in the browser from your own V1.1.0 file. The file isn't uploaded.
- [Editor](https://sfranjou.com/gp50/editor/): edit presets, reorder the effect chain, change parameters and manage captures over USB. It also opens preset files, and has a demo mode that works without a pedal.
- [Trainer](https://sfranjou.com/gp50/trainer/): turns a NAM A2 Full file into an LTTC capture. It trains on your computer, using the GPU if the browser supports WebGPU, and saves its progress so you can stop and resume.
- [Captures](https://sfranjou.com/gp50/captures/): 10 ready-made LTTC captures (RAT, Klon, Morning Glory, BE-OD, and Marshall, Orange, JC-120, Vox, Fender and Matchless amps), with credits and links to the original TONE3000 captures.
- [Uploader](https://sfranjou.com/gp50/uploader/): sends a capture to a user slot on the pedal.

### Browser and file support

- The web tools need Chrome, Edge or desktop Firefox to connect to the pedal. Make sure Valeton Suite is closed when connecting via web tools.
- The trainer only accepts NAM A2 Full files.

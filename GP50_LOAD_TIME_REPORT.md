# GP-50 page load report

The editor and installer now do less work before their controls are ready. In local Chrome tests with a fixed delay on every HTTP response, the editor was ready **416 ms sooner** and the installer showed its release list **212 ms sooner**.

## What the production report showed

In the Cloudflare report for October 30 to November 29, 2026, the editor had the highest 75th-percentile page load time at 1.93 s. The installer followed at 1.45 s and the uploader at 1.14 s. Across the reported traffic, first content appeared at 456 ms P75, while full page load took 1.17 s P75. The report measures those timings separately and does not track when individual controls start responding. [Cloudflare timing definitions](https://developers.cloudflare.com/web-analytics/data-metrics/page-load-time-summary/)

## Why the pages were slow and what changed

- **Editor.** The browser downloaded the JavaScript import chain before it started requesting the effect catalog. The editor then waited for the catalog before wiring up **Connect pedal**. The HTML now preloads the catalog so both downloads can overlap. The editor imports demo audio only when demo mode is active, and it imports the GP-50 modules it uses directly. **Connect pedal** is disabled while setup runs. A capture link still selects the capture named in the URL. [Editor HTML](content/gp50/editor/index.html) · [Editor script](content/gp50/editor/editor.mjs)
- **Installer.** The page waited for the firmware patcher and its compression modules before requesting the release list. It now fetches the release list during startup. When you select a stock firmware file, it loads the patcher, fetches the release patch, and reads the local file in parallel. The release and file controls stay disabled while a build is running so a second selection cannot replace it mid-build. [Installer HTML](content/gp50/installer/index.html)
- **Uploader.** Importing the specific GP-50 modules it uses removes two JavaScript requests from initial load. [Uploader script](content/gp50/uploader/uploader.mjs)

## Local Chrome results

The comparison used five cold navigations per version and the median. A local server added 100 ms before every response and disabled HTTP caching. The baseline was the checkout as it was before the speed changes. These timings show the effect of the request order under that test setup. Production P75s will depend on visitor networks, devices, and cache state.

| Check | Before | After |
| --- | ---: | ---: |
| Editor Connect handler ready | 963 ms | 547 ms |
| Installer release list populated | 532 ms | 320 ms |
| Editor JavaScript module requests at startup | 22 | 15 |
| Installer JavaScript module requests at startup | 3 | 0 |
| Uploader JavaScript module requests at startup | 15 | 13 |

Chrome reused the editor's catalog preload in all five runs, with one HTTP request for the catalog per navigation. The installer made its first patcher request only after file selection. An unavailable release list showed an error and kept the file button disabled. An invalid firmware file left the installer ready to try again. A stock V1.1.0 file produced the expected SHA-256. The editor selected a capture from a direct link, and the uploader connected to a simulated pedal.

## How to check locally or after deployment

1. From the repository root, run `python3 -m http.server 8000 --directory content` and open [the local editor](http://localhost:8000/gp50/editor/). For a deployment check, use the same paths on the preview or production host.
2. In Chrome DevTools, open **Network**, check **Disable cache**, choose a throttling preset, and reload. The catalog request should start alongside the editor scripts. Filter for `catalog.json` to check that it appears once, and filter for `live.mjs` to check that the normal editor never requests it.
3. Open [the installer](http://localhost:8000/gp50/installer/) with the same settings. The release list should populate with no request for `patcher.mjs` or the compression modules. Select the stock firmware file and check that those requests begin and that **Download modified firmware** becomes available after verification.
4. Turn off **Disable cache** and repeat with a normal reload. The current production responses are already gzipped, and Netlify asks the browser to revalidate cached files before reuse. If those requests still take significant time on repeat visits, consider longer cache lifetimes for files whose URLs change when their contents change.
5. After deployment, compare Cloudflare P75 by path over a comparable traffic window. For a physical-pedal check, connect the GP-50 in a supported browser and confirm that the editor reads presets and capture slots.

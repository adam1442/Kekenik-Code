# Kekenik Code 0.3.0

A stability, safety and quality release. No new headline feature: this version works through the review findings of
two code reviews, the **Profiler** (`pfix-01` .. `pfix-08`) and the **XAML Preview** (`xpv-01` .. `xpv-06`).
Everything below is merged into `main`. IDs in brackets (P-xx, N-xx, XP-xx, NF-xx) are the finding IDs of the reviews.

## Summary
* **Profiler**: safer data handling, more reliable recording, analysis that no longer reports "healthy" for what was not
  measured, faster and lighter heap analysis, a steadier UI, session management (pin, evict, disk use) and launch options.
* **XAML Preview**: no more hangs and leaks in the preview host, faster and fresher renders, closer to real WPF output,
  a safer Restricted Mode, and a better editing experience.
* The preview host is now **required** in the portable ZIP and is self-tested during the release build.

---

## Kekenik Profiler

### 1. Data safety (pfix-01)
* The profiled app no longer inherits the IDE's or the profiler host's environment variables (P-01).
* Taking a heap snapshot always sends the user's disk quota; the host has no default quota of its own (P-03, N-01).
* The clean-up job deletes only known files inside the profiler's own folders, and also removes a half-written
  `markers.json.tmp` (P-18).
* Stopping the host, or the host stopping when idle, no longer kills the app that was launched for profiling (P-10).

### 2. Capture (pfix-02)
* A heap snapshot of the recorded process now works during the recording; a recording that ends during a snapshot is
  handled (P-02).
* An app that never connects is no longer reported as "cancelled" (P-11).
* Events are drained before a launched app is resumed, and reading the trace can no longer hold up `session.start` or
  a failed start (P-12).
* The profiler waits for the .NET runtime of an app that the IDE has just launched (P-13).
* A launched app that reads its input now gets end-of-file instead of blocking (P-14).
* Only `isJITOptimizerDisabled` marks a build as a debug build (P-22).
* Snapshot markers count from the start of the trace (P-23).
* The host disposes a live subscription when the profiled app has ended (P-24).

### 3. Analysis (pfix-03)
* What was **not recorded is reported as "not measured"**, never as healthy (P-05).
* Task getters and awaiters count as a wait only when the thread is not running (P-04).
* Sampled lock waits of every thread are listed, filtered and sorted together with the measured ones; a library thread
  that waits for work is not reported as a lock wait site (P-06).
* One table of blocking methods; the unreachable CPU timeline was removed (P-25).
* The thread-starvation rule uses the processor count of the machine where the recording was made (P-26).
* The profiler stops recording events that nothing reads (P-07).
* Event cache version 2: old sessions are analysed again (P-21).
* Fixed false "unknown" freezes and an empty Lock waits page.

### 4. Host performance (pfix-04)
* One analysis per session folder; cancelling a request only stops waiting, `analyze.cancel` stops the build (P-08).
* Pages that contain stacks are cut by size and the rest is fetched on demand, so they stay below the protocol line
  limit (P-09).
* The profiler shows when a record limit was reached, and at what time (P-16).
* The last freeze results and `cpu.diff` baselines are kept, small and bounded (P-17).

### 5. Heap and insights (pfix-05)
* The LOH-churn rule counts every large allocation, not only the first page (N-02).
* Delete and rename keep the snapshot's session marker in step (N-03).
* Idle snapshot views are released and the dominator budget is sized from free memory (N-04).
* Faster: string values are read in blocks and dominator parents are marked in an array (N-05).
* Memory dumps left behind by a killed host are removed, never one that a running host still holds (N-06).
* A forced collection is recognised by its GC reason, not only by generation 2 (N-11).

### 6. Front end (pfix-06)
* The Live page ends with a reason when the host fails or stops (P-15).
* A failed write to the host rejects pending requests and is logged (P-27).
* "My code" exceptions are filtered in the host, more rows can be loaded, and a cut lock list is shown as cut;
  long exception and lock pages are cut at the protocol line limit (P-20).
* The ignore list and the editor overlay follow the workspace (N-07).
* The editor overlay analyses nothing by itself and gives way to user requests (N-08).
* One snapshot lock; the in-flight snapshot and the filters survive leaving the Memory page (N-09).
* A workspace switch drops the old recordings, and the sessions list pages beyond 100 sessions (N-10).

### 7. Sessions (pfix-07)
* The host reports evictions, pinned sessions and disk use; unreadable sessions are dated by their folder (P-19).
* New in the UI: eviction notification, **pin/unpin** in Sessions, and disk use of all projects (P-19).
* The disk quota leaves alone anything that any window read in the last 30 minutes (N-12).

### 8. Launch options (pfix-08)
* When profiling a project you can set **arguments, environment variables and a `launchSettings` profile**.
* `session.start` has `hideArgs`, which keeps the arguments out of `session.json`.

### Review fixes after integration
* The editor overlay never builds an analysis cache (`cachedOnly`, `E_NOT_ANALYZED`) (N-08).
* A recording that finishes after a folder switch is not selected (N-10).
* The janitor also removes a half-written `markers.json.tmp` (P-18).

---

## XAML Preview

### 1. Stability (xpv-01)
* Longer cold-render timeout, a configurable render timeout, and the preview pauses after 2 timeouts (XP-01).
* `listFonts` is not queued before the first render (NF-03).
* Code of the previewed project can no longer write to the protocol streams (NF-04).
* Host memory restarts are relative to the first-render baseline (XP-03).
* The idle-stop timer is armed after start and after requests while the preview is hidden (XP-13).
* The host never touches UNC paths referenced by previewed XAML (XP-10).
* Temporary pictures of the preview are cleaned up (XP-26).

### 2. Performance (xpv-02)
* Slow renders are not starved while you type (NF-05); the host collects garbage lazily after renders (XP-02).
* Identical renders are skipped (XP-14); **Manual** mode ignores automatic triggers (XP-15).
* The msbuild output lookup is cached, including "not found" (XP-21).
* At most one hidden visual tree is kept in the host (NF-07).
* One hover lookup per frame, without sorting (XP-28).
* Pictures are loaded from a private copy, so files are never locked, and there is no blocking GC (XP-02).

### 3. Freshness (xpv-03)
* The preview follows the merged resource graph of `App.xaml`, validates the dictionary cache transitively, honours
  unsaved editor buffers and refreshes on external file changes (NF-01, NF-02, XP-04, XP-05, XP-16).
* Cached dictionaries follow their pictures and missing merged files.
* The file watcher no longer marks a manual preview stale when its own file is saved.

### 4. Fidelity (xpv-04)
* A stand-in for the root `Window` (NF-06, XP-06, XP-07); a warning when `Loaded` is used (NF-08).
* `d:` design-time attributes replace the real attributes (XP-23).
* Clipped element rectangles (XP-27).
* Only appearance setters of a compiled Window style are copied; `Page` roots no longer crash on `WindowWidth`.
* A zero height is omitted from the element.

### 5. Security (xpv-05)
* A declined assembly confirmation is remembered for the app session; only **Confirm…** asks again (XP-08).
* Restricted Mode allows safe data providers, and strips factory methods, unsafe types and compatibility bypasses;
  there is no arbitrary `Assembly.Load` (XP-09, XP-12).
* Other spellings of a type reference are caught (`TypeName=`, property elements, `x:Type` content) (XP-12).
* No warning for a dropped design-time value (XP-12).
* Texts and comments about Workspace Trust and the assembly confirmation were corrected (XP-11).
* Modern build output is preferred, a note for .NET Framework projects, dependencies are resolved from `deps.json` (XP-22).

### 6. User experience (xpv-06)
* The preview host is **required** in the portable ZIP, self-tested and built ReadyToRun (XP-24, XP-25).
* Screen-scaled rendering, a shared zoom, selection and source ranges that survive renders and edits, and adaptive
  typing renders for slow PCs (XP-17, XP-18, XP-19, XP-20).
* **WPF binding errors** are reported as preview warnings.
* A save drops the pending typing render, deleted ranges stay deleted, and extra pixels respect the host's 4096 px limit.
* Fixed the `createDefaultEnv` export that the build watcher had broken.

---

## Documentation and tests
* Profiler stage notes 01 .. 08 (`docs/profiler/HANDOFF-*.md`) and XAML preview handoffs 01 .. 06 (`docs/xpv/`).
* XAML preview behaviour, required host and manual Windows checks (`docs/XAML_PREVIEW.md`).
* New automated tests: profiler gate rules, host-shutdown and end-of-file fixtures, eviction event capture; e2e for
  binding errors, scaled rendering and the root-window stand-in; host tests for dictionary caching.
* The Persian profiler tutorial website is linked from the README; links were updated after the repository rename.

## Requirements
* Windows 10 x64 (or newer) with the Microsoft Edge **WebView2** runtime.
* **.NET 8 runtime or newer** for the profiler component (`tools\profiler-host`, included in the ZIP).
* A .NET 6+ target app. Building projects needs the .NET SDK.

## How to update
*Settings ▸ Updates ▸ Check for updates*, or unzip the new ZIP and keep your `data` folder.

## Known limitations
Unchanged from 0.2.0, see [profiler/KNOWN_LIMITATIONS.md](profiler/KNOWN_LIMITATIONS.md). The fixes in this release are
verified by automated tests (Linux and Windows CI); manual Windows checks are listed in
[WINDOWS_TEST_CHECKLIST.md](WINDOWS_TEST_CHECKLIST.md).

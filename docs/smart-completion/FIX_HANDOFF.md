# Smart Completion fixes — HANDOFF

## Agent 1 of 3: local model (slow editor, no ghost text) — branch `fix/smart-completion-perf`

### Hypotheses
| Hypothesis | Verdict | Evidence |
|---|---|---|
| 6 s time limit is shorter than reading the prompt | plausible, by arithmetic from the user's log | 640 tokens at 65 tok/s ≈ 10 s |
| automatic threads take all physical cores | confirmed in code | `logical / 2` (up to 8), no priority flag |
| `input_extra` changes while typing and kills the cache | confirmed | measured: changed extra → 5 of 707 tokens cached (same extra: 617). In code the related types are ordered by distance to the caret |
| `--cache-reuse 256` is too large for small prompts | confirmed by reading llama.cpp (chunks below N are not reused); effect of 32 not measured separately | |
| large batch delays the cancel | confirmed | measured below |
| (new) `/infill` cuts the prefix to `3*(n_batch/4)` tokens from the front | confirmed in llama.cpp b13806 `format_prompt_infill` and measured | lowering `-b` alone would have made the start of the prompt slide |

The two-consecutive-prompts comparison is a unit test on the built request (`src/features/ai/__tests__/perf.test.ts`), not a capture from the user's PC.

### Measurements (Linux, 2 cores, llama.cpp b13806 Linux build, Qwen2.5-Coder 0.5B Q8; NOT the target PC)
| | slot busy after a cancel | cold read of ~510 tokens |
|---|---|---|
| old arguments (default batch, ~900 token prompt) | 4.08 s | — |
| `-b/-ub 512` | 2.24 s | 3.07 s |
| `-b/-ub 128` | 0.93 s | 3.19 s |
| `-b/-ub 64` (chosen) | 0.57 s | 3.46 s |
| `-b/-ub 32` | 0.55 s | 3.86 s |

* `-t 1` vs `-t 2` (`-b 64`): 91 vs 170 tok/s reading, 14 vs 23 tok/s generating.
* Typing with `/completion`: 505 tokens cached, 6–7 read, ~0.37 s per request (8 generated tokens).
* A cancelled request keeps what it had read (192 tokens cached on retry after 2 s).
* `/completion` with our template answers the same as `/infill`, with and without related code (checked with 8 tokens on one snippet; the repo header for the plain case was added afterwards, as `/infill` has it).

### Done
* Rust: `auto_threads` = `logical/2 - 1` clamped to 1..2; `BELOW_NORMAL_PRIORITY_CLASS`; `--poll 0`; `--cache-reuse 32`; `-b/-ub 64` only when the model has a
  catalog template (or borrows one) — those now go through `/completion` with the same layout `/infill` uses; custom GGUFs without a template stay on `/infill` with the default batch.
  `timings_per_token` → `promptTokens`/`promptMs` on delta events.
* Defaults (stored values are never rewritten): `promptTokens` 512 (new), `suffixTokens` 64 (new), `relatedCode` off, `maxTokens` 24, `multiline` off, `timeoutMs` 10000.
  `context` (`-c`) stays 4096 on purpose: local chat shares the server and a different value would restart it on every switch.
* Prefix starts on block boundaries; suffix is at most 1/8 of the prefix; related code is fixed per window + member.
* One editor request on the wire; only the newest later one waits, until Rust confirms the end (5 s fallback).
* Prompt size shrinks from the server's timings or after a timeout (`promptBudget.ts`); status bar shows timeout / loading / error / off / paused.
* CI also runs on `fix/**`.

### Tested
`tsc --noEmit` and the full `vitest run` locally; new `perf.test.ts` (>80 % common prefix, single flight, budget, status notes); Rust tests for arguments,
priority flags, threads for 1/2/4/6/8/64 logical cores, prompt layout — run only in CI.

CI run 53156174030 on `77b72d1` (last code commit): success (linux, rust tests, windows, desktop-preview, engine smoke).

### Not tested / open
* **Nothing was run on Windows 10 or on the user's laptop**: priority, thread count, editor/Roslyn responsiveness and whether ghost text now appears are unverified.
* The app itself (Monaco, status bar) was not clicked.
* With 1 automatic thread (2 or 4 logical cores) reading is about half as fast. A 4-core CPU *without* hyper-threading also gets 1; the user can set *CPU threads*.
* The first request after the window start jumps a block (or after moving elsewhere) still reads the whole prompt.
* The status bar note stays until the next model answer.
* If a stored `timeoutMs` of 6000 or `relatedCode: true` exists, it is kept; the prompt shrinks, but the user may want to reset these.

### Manual check on the weak PC
1. Model on; Task Manager → Details: `llama-server.exe` priority *Below normal*.
2. `data\logs\llama-server.log`: `n_threads` ≤ 2, `print_timing` lines present, `f_keep` close to 1 while typing on one line.
3. Type, pause ~8 s once (cold), type again: ghost text should appear within a second or two; Roslyn completion stays responsive.

## Agent 2 of 3: hang / crash with "Index the project for suggestions" — same branch

### Hypotheses
| Hypothesis | Verdict | Evidence |
|---|---|---|
| indexing on the UI thread, one big file parsed at once | confirmed | baseline longest block 94–98 ms on 2 fast-ish cores (a weak PC is slower) |
| "about two thirds of the time" (8 ms work / 12 ms gap) | plausible from the constants; not measured separately | |
| `bytes` under-estimates the heap | confirmed | 149 MB kept for an estimate of 64 MB; the n-gram table was ~60 % of the heap (a string key + a `Map` per entry) |
| up to 4000 files with no total-size limit, wrong root scanned | confirmed in code | only a per-file limit existed |
| every `setCs` bumps `version` → whole-index work again | confirmed in code (memo keyed by `version`; `bodies()` not cached at all) | cost measured only as "first query": 35 ms at 2202 files |

**Not proven:** that these are what killed the WebView on the user's PC. No dump / log from that machine was seen.

### Measurements — `node scripts/bench-index/run.mjs [sizes]` (`WEAK=1` for weak-machine limits)
Linux, 2 cores, Node 20, synthetic C#/XAML (3:1). Before = commit `c1dbefb`; after = real `WorkerParser` + `index.worker.ts` on `worker_threads`.

| files | | indexed | time | peak heap | kept heap | longest block (main) |
|---|---|---|---|---|---|---|
| 200 | before | 200 | 0.7 s | 18 MB | 11 MB | 95 ms |
| | after | 200 | 0.7 s | 12 MB | 5 MB | 18 ms |
| 1000 | before | 1000 | 2.7 s | 73 MB | 51 MB | 94 ms |
| | after | 1000 | 3.0 s | 34 MB | 23 MB | 35 ms |
| 4000 | before | 2202 (capped) | 7.6 s | 200 MB | 149 MB | 98 ms |
| | after | 2145 (capped, 64 MB) | 5.6 s | 78 MB | 61 MB | 27 ms |
| 4000 | after, WEAK | 1500 (capped) | 3.4 s | 54 MB | 36 MB | 18 ms |

* Heap = main isolate only. Whole-process RSS growth in the "after" runs (includes the worker): 122 MB (4000), 91 MB (4000 WEAK).
* Longest block varies run to run (13–35 ms seen). The first query after a 4000-file scan: 15–18 ms.
* Per keystroke with a 1500-file index (not part of the scan): `buildContext` 2–16 ms, body source 14–21 ms, n-gram ~1 ms (4 k and 200 k character files).

### Done
* Parsing / extraction in a Web Worker (`index/index.worker.ts`, `parseFile.ts`, `parserClient.ts`); the UI thread only reads, decodes and merges (`ProjectIndex.apply`). The index itself stays on the
  UI thread: sources and the gate query it synchronously. Worker is terminated after the scan. Open / saved files > 30 k characters are parsed there too.
  If the worker cannot start, only files <= 40 k characters are parsed (on the UI thread).
* n-gram table keyed by a 32-bit hash, single successor packed into a number; estimate constants calibrated.
* Limits (`limits.ts`): 4000 files / 32 MB / 6000 folders; 1500 / 10 MB / 2500 when <= 4 logical cores or <= 4 GB `deviceMemory`. Drive, share and user-home roots are not scanned.
  Stop when `performance.memory` grew by 3 x the memory setting or passes 70 % of the heap limit. Method bodies limited to half of the budget.
* Scan starts after the language server is `ready` + 5 s (no server: 20 s; stuck: 5 min), pauses 1.5 s after typing and in Power Save, progress and **Stop Indexing** in the status bar.
* Crash-loop guard (`crashGuard.ts`): flag `data/smartcomplete/index-scan.flag` written before the scan, removed 30 s after it. Found at the next start → the setting is reset (off) and a sticky
  notification is shown. Normal close / reload during a scan is marked (`beforeunload` and `kekenik:clean-exit` from `markCleanExit`) and not counted.
* Whole-index aggregates are reused for up to 10 s in projects over 200 files.

### Tested
`tsc --noEmit`; full `vitest run` locally (before the last small fixes; afterwards smartcomplete + registry golden: 428 passed). New: `crashGuard.test.ts`, `indexScan.test.ts`
(flag before first read, crash → off and nothing read, replaced first scan still reports, cancel, limits, root, heap stop, typing pause, start gate, worker client with a fake worker).
The worker entry bundles on its own with Vite (45 KB). CI: see the end.

### Not tested / open
* **Nothing was run on Windows, in WebView2 or on the user's laptop.** Unverified there: the worker loading under the Tauri CSP, `performance.memory` / `deviceMemory`, the status bar and notification,
  whether the clean-exit mark survives `win.destroy()` (if not: closing during a scan turns indexing off by mistake), and whether the hang is gone.
* The guard only covers the scan + 30 s. A crash later (while querying the index, or with the option off) is not detected.
* A second app instance sharing the same data folder during a scan would see the flag and switch indexing off.
* A worker has no heap cap of its own; one file is limited to 256 k characters and 30 s.
* After a crash, cancel or limit nothing resumes by itself: switch the option off / on (or reopen the project).

### Manual check on the weak PC
1. Turn the option on: after Roslyn is ready the status bar shows `indexing n/m`; typing stays smooth; Task Manager memory settles.
2. Close the app normally during indexing, reopen: the option is still on.
3. Kill the app (Task Manager) during indexing, reopen: the option is off and the notification appears.

CI run 53161538801 on `63ce830` (last code commit of agent 2): success — linux (tests + production build), windows, rust tests, desktop-preview, engine smoke, fixtures.

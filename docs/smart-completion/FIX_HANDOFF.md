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

# Profiler fixes, stage 04: host performance and limits

Branch `agent/pfix-04-host-performance`, based on `agent/pfix-03-analysis` at `d5a8892`.

| Item | Status |
|---|---|
| P-08 cancelling a request during an analysis breaks the next one with `E_BUSY` | fixed |
| P-09 freeze and allocation-site pages can exceed the 1 MB line limit | fixed |
| P-16 record limits keep only the start of a recording | partly: the cut-off time is stored and shown; **no reservoir or incremental aggregation** |
| P-17 heavy analyses repeated without a cache | fixed |

No item was "not a bug".

## P-08
* `CpuService.BuildOnceAsync`: one build per session folder with its own token. Cancelling a request (`cancel`, client
  timeout, changed filter) only stops waiting; the next request for that session waits for the same build.
* New request `analyze.cancel` (it was a reserved name) stops the build. `Recorder.cancelAnalysis` sends it. The trace
  conversion cannot be interrupted, so a request made right after waits for the stopped build and then builds again.
* The host's idle watchdog counts a running build as busy (`CpuService.Building`). `Dispose` cancels it.
* Changed: `CpuService.cs`, `HostService.cs`, `Protocol/Messages.cs` (`Capabilities`, `Planned` is now empty),
  `host/protocol.ts`, `session/recorder.ts`, `PROTOCOL.md`, golden `hello.response.json`, `ServerTests.cs`.
* Tests: `CpuAccuracyTests.A_cancelled_analysis_can_be_retried_at_once` (both kinds of cancel, no `E_BUSY`),
  `tests/profiler/recorder.test.ts`.
* **Behaviour change:** an analysis that nobody waits for now runs to its end. Until then a recording, a snapshot or an
  analysis of **another** session gets `E_BUSY`. Before, it stopped after the conversion step. Only the "Cancel analysis"
  button stops it; an analysis that a page started has no such button.

## P-09
* `Analysis/Events/PageBudget.cs`: `ui.freezes` and `alloc.callsites` pages are cut at about 800 KB of rows (at least one
  row). `total` is unchanged. Applied only in `CpuService.QueryAsync`, so `InsightInputBuilder` still reads whole pages.
* `RuntimeQueries.uiFreezes` / `allocationSites` fetch the following pages until the requested number of rows. **Use these,
  not a raw `query`,** for the two views.
* Tests: `RuntimeViewTests.Pages_with_many_deep_stacks_stay_under_the_protocol_line_limit`, two in
  `tests/profiler/runtimeQueries.test.ts`.
* Each further page of `alloc.callsites` groups the allocations again (freezes are cached, see P-17).

## P-17
* `RuntimeViews.Freezes`: the last 4 results, keyed by threshold, threads and user modules. The session is implicit:
  the object belongs to one loaded session and is dropped with it, so switching sessions starts empty.
* `CpuService.ReduceAsync`: the last 2 `cpu.diff` baseline tables, keyed by session folder, cache time stamp and the
  filter fields `CpuViews.Shares` reads.
* **A new query field that changes either result must be added to its key.**
* Tests: `RuntimeViewTests.Freeze_detection_is_reused_until_the_question_changes`,
  `The_baseline_of_a_comparison_is_read_once`.
* Not measured: the speed gain on a weak PC and the size of a baseline table for a large app.

## P-16
* `EventHeader.{Exceptions,Contentions,Allocations,Gcs}CutMs` and `CpuMeta.CappedAtMs`: time of the first dropped record.
  Sent as optional `info.cutOffMs` and `summary.cappedAtMs`, left out when the list is complete.
* `info.capped` of `alloc.*`, `exceptions.*` and `locks.list` now means **that** list was cut. Before, any limit set all.
* `EventCache.Version = 3`: old sessions are analysed again on first open.
* UI: banners in Events (exceptions, lock waits), GC, allocations and CPU. The CPU page had no sample-limit banner before.
  New texts are in `strings.mem.ts` and `strings.cpu.ts`.
* `CpuCacheBuilder.SampleLimit` is a test seam.
* Test: `RuntimeViewTests.A_record_limit_reports_when_it_was_reached`.
* **Still open:** records after a limit are still dropped. The master timeline has no cut-off marker, and its rates show
  zero after the cut-off. Silent limits not covered: GC pauses, pool adjustments and counter points.

## Verification
* Local, Linux (.NET 10 SDK, 8 runtime): `dotnet test --filter 'Category!=Perf'`: 361 passed, 21 skipped (base: 357, 21).
  `tsc --noEmit` clean. Profiler vitest files: 377 passed.
* On a 2 GB machine, leftover build servers made analysis tests fail with `E_LOW_MEMORY`; after
  `dotnet build-server shutdown` all passed.
* CI: see the last `ci-check` run of the branch.

## Still unverified (needs Windows and the real UI)
* "Cancel analysis" on a large recording, then opening the session again.
* The Freezes and allocation pages of an app with very many freezes.
* The new banners (no test renders them; reaching a real limit needs a very long or very busy recording).

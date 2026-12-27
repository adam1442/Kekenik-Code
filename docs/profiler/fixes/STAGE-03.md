# Profiler fixes, stage 03: analysis

Branch `agent/pfix-03-analysis`, based on `agent/pfix-02-capture` at `ae240ec`.

| Item | Status |
|---|---|
| P-04 freeze kinds ignore whether the thread is running | fixed |
| P-05 "no starvation" / "no freezes" for data that was not recorded | fixed (as "not measured"; no new keyword enabled) |
| P-06 sampled lock waits only on the UI thread | fixed |
| P-07 events recorded but never processed | fixed (switched off; no new UI) |
| P-21 old event caches keep old results | fixed (`EventCache.Version = 2`) |
| P-25 dead CPU timeline, two blocking-method tables | fixed |
| P-26 starvation uses the analysing machine's processor count | fixed |

No item was "not a bug".

## P-04
* `Task.get_Result`, `GetResultCore` and `TaskAwaiter.GetResult` / `HandleNonSuccess*` / `ValidateEnd` count only when the
  thread is not running. The `Task<` prefix is gone. Type arguments are removed before matching
  (`MethodNames.WithoutTypeArguments`): the old ``Task`1.get_Result`` pattern could not match an instantiated type.
* `Task.Wait*`, `InternalWait*`, `SpinThenBlockingWait*` still count while running (a spinning wait is a wait).
* Tests: `RuntimeUnitTests` (CPU work inside a continuation; blocked getters).

## P-25
* `Analysis/Cpu/WaitClassifier.cs` holds the only table: method → kind. **Add blocking methods there and nowhere else.**
* **Behaviour change:** CPU views now show file, directory, pipe, HttpClient and SqlClient calls outside managed code as
  *waiting* (before: *native*). Freezes now also call socket `Accept`/`Poll`/`Select` and pipe reads `syncIo`.
* `CpuViews.Timeline`, `Downsample`, their tests and `golden/cpu-view.timeline.json` are removed.
  `tests/profiler/cpuQueries.test.ts` reads the runtime golden instead.

## P-06
* `RuntimeViews.SampledLockWaits` reads the samples of every thread. Parked runtime threads, stacks without user code and
  stretches covered by contention events are skipped. A site needs 10 ms in total.
* The text filter applies to the rows, and measured and estimated rows are sorted together. `LockInfo` stays measured only.
* The lock insight rules get measured rows only (`InsightInputBuilder`), because they say "Measured".
* Changed: `strings.mem.ts` (help text), `PROTOCOL.md`, `GC_ANALYSIS.md`, `UI_FREEZE.md`. Test: `RuntimeViewTests`.
* **Limits:** a user thread that waits for work with `SemaphoreSlim` / `BlockingCollection` is listed, as an estimate.
  A UI-thread wait with no user frame at all is no longer listed (it still shows on the Freezes page). The "healthy
  locks" insight looks at measured waits only, so it can say healthy while this page has large estimated rows.

## P-05
* New field `Starvation.measured` (`Threading` keyword in the session's providers, else profile `cpu`/`full`). The Thread
  pool page shows "not measured"; the `pool.starvation` rule answers "not evaluated".
* `model/sampling.ts` (`stacksSampled`): CPU and Freezes pages show "not recorded" for memory recordings, and the
  Overview shows a dash for freezes, not 0.
* The default `quick` profile therefore never measures starvation. Adding `Threading` to it needs an overhead measurement.
* Changed: `protocol.ts`, `PROTOCOL.md`, golden `runtime-view.threads.list.json`, profiler strings. Tests:
  `RuntimeViewTests`, `tests/profiler/sampling.test.ts`, `tests/profiler/overviewHealth.test.ts`.

## P-07
* `CaptureProfiles.Get` no longer enables `WaitHandle`, the `System.Net.*` providers or GC survival.
  `networkEvents` / `gcSurvival` stay in settings, protocol and `CaptureOptions` and do nothing.
* Whoever builds a network or WaitHandle view has to turn them on again. Test: `StoreTests`.

## P-26
* New optional `processorCount` in `session.json`; old sessions fall back to the analysing machine.
* Changed: `SessionStore.cs`, `Recording.cs`, `protocol.ts`, `DATA_MODEL.md`, `GC_ANALYSIS.md`, golden
  `session.stop.response.json`. Tests: `RuntimeViewTests`, `CaptureTests`.

## P-21
* The version is in `EventData.cs`. A failed load rebuilds both `events.kev` and `cpu.kca`, so it covers the P-25 change
  too. Each old session is analysed again the first time it is opened.

## Verification
* Local, Linux (.NET 10 SDK, 8 runtime): `dotnet test` without `Category=Perf`: 357 passed, 21 skipped. `tsc --noEmit`
  clean. Profiler vitest files: all passed. CI: see the last `ci-check` run of the branch.
* On a 2 GB machine, build first and run `dotnet build-server shutdown` before the tests, or the capture tests fail with
  "Only about N MB of memory is free".
* No file outside the profiler was changed.

## Still unverified (needs Windows and the real UI)
* The three "not recorded / not measured" messages in the app.
* Lock waits and freeze kinds on a real WPF app and a real console or ASP.NET app (the tests use hand-made stacks).
* How much noise the all-thread lock estimates have on a large app.

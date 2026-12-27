# Profiler fixes, stage 06: front end

Branch `agent/pfix-06-frontend`, based on `agent/pfix-05-heap-insights` at `e3e80d6`.

| Item | Status |
|---|---|
| P-15 Live page stays "Live" after the host fails or stops | fixed |
| P-20 "my code only" for exceptions filtered one page; lock list cut silently | fixed |
| P-27 a failed stdin write is swallowed | fixed |
| N-07 ignore list loaded once; overlay of the old folder stays | fixed |
| N-08 selecting a session starts heavy analysis | fixed (one limit, see below) |
| N-09 Memory page unmount loses the snapshot in flight and the filters; two snapshot locks | fixed |
| N-10 old selected session and old heap paths after a workspace switch; 100-session limit | real, fixed (paging added) |

No item was "not a bug". The review report only describes P-15, P-20 and P-27; N-07 to N-10 come from the task text.

## P-15
* `store/liveStore.ts`: a live subscription follows `useProfilerHost`; any status but `ready` ends it with the host message.
* No automatic reconnect: leaving the page and coming back subscribes again.
* Test: `tests/profiler/liveFeed.test.ts`.

## P-27
* `host/transport.ts`: a failed write is logged and ends the transport after 250 ms (unless the exit event arrives first,
  which keeps the exit code for the start-failure diagnosis). The client then rejects every pending request.
* Test: `tests/profiler/dataSafety.test.ts`.

## P-20
* `RuntimeViews.cs`: `exceptions.group` applies `myCodeOnly` before paging; `total` counts the matching groups, `info`
  stays unfiltered. The field already existed, so no message changed. `PROTOCOL.md` updated.
* `PageBudget.cs` now also cuts `exceptions.group` and `locks.list` pages; `RuntimeQueries.exceptionGroups` / `locks`
  fetch the following pages. **Use these, not a raw `query`.**
* `EventsView.tsx`: "Only N of M rows are shown · Load more" for exceptions (300 per step) and lock sites (100).
* Tests: `RuntimeViewTests.cs`, `runtimeQueries.test.ts`, `memoryViews.test.ts`.
* Not covered: the per-thread lock list is still limited to 100 by the host (20 shown).

## N-07
* `ide/overlayFeed.ts`: saves the list only under the folder it was loaded for; a switch reloads it and clears the overlay.
* Test: `tests/profiler/overlayFeed.test.ts`.

## N-08
* The overlay loads by itself only for `analyzed` sessions, or after a user request analysed the session in this run.
* `host/client.ts`: `RequestOptions.background` (IDE only, not on the wire): refused while another request is open and
  cancelled when one arrives; the overlay retries every 1.5 s. A successful user `query` / `insights.list` /
  `analyze.start` emits the local event `client.analyzed`.
* Tests: `client.test.ts`, `overlayFeed.test.ts`.
* **Behaviour change:** a `saved` or `incomplete` recording has no editor overlay until one of its pages was opened.
* **Limit:** an `analyzed` session whose cache has an old version is rebuilt by the background request. Cancelling a
  request does not stop a build (P-08), so another session can get `E_BUSY` meanwhile, and after "Cancel analysis" the
  overlay may ask again. A host answer that says whether the cache is current would close this.

## N-09
* `useSnapshot.busy` is the one lock for Live and Memory snapshots; the Memory side says why it cannot start.
* `HeapProvider` no longer resets `useMem`; `snapshotService` resets it (and cancels the snapshot) on a workspace switch.
  `HeapProvider` reloads the list after a Live page snapshot.
* Test: `tests/profiler/snapshotService.test.ts`.

## N-10
* `sessionsStore.ts`: a switch empties the list and the selection; late answers of the old folder are dropped.
  `sessionsApi.more` and a "Show more" button page beyond 100.
* `HeapProvider` rebuilds its queries when the root changes.
* Test: `tests/profiler/sessionsStore.test.ts`.
* **Still open (seen, not changed):** a recording that finishes after a switch is still selected by `showReady`
  (`session/service.ts`); the quota bar adds up only the loaded pages.

## Files
`src/features/profiler/`: `host/{client,transport,runtimeQueries}.ts`, `store/{liveStore,sessionsStore}.ts`,
`ide/overlayFeed.ts`, `memory/{HeapProvider.tsx,snapshotService.ts}`, `views/{SessionsView,events/EventsView}.tsx`,
`strings.mem.ts`. `tools/ProfilerHost.Core/Analysis/Events/{RuntimeViews,PageBudget}.cs`,
`tools/ProfilerHost.Tests/RuntimeViewTests.cs`, `docs/profiler/PROTOCOL.md`, `tests/profiler/`. No shared file changed.

## Verification
* Local, Linux: `tsc --noEmit` clean; profiler vitest files passed; `dotnet test` for RuntimeView, Golden and InsightRule
  tests: 146 passed. CI: see the last `ci-check` run of the branch.

## Still unverified (needs Windows and the real UI)
Everything on screen: the ended Live page, "Load more", the overlay timing, the Memory page while a snapshot runs, and a
real folder switch. No test uses a real host process for P-15 or P-27.

# Profiler fixes, stage 05: heap and insights

Branch `agent/pfix-05-heap-insights`, based on `agent/pfix-04-host-performance` at `6b0e85a`.

| Item | Status |
|---|---|
| N-02 LOH churn rule sums only the first 500 large allocations | fixed |
| N-03 deleting or renaming a snapshot leaves its session marker | fixed |
| N-04 loaded snapshots are never released; fixed dominator budget | fixed |
| N-05 two reads per string in the heap summary; `HashSet` of all parents | fixed (speed gain not measured) |
| N-06 an abandoned `capture.dmp.tmp` stays on disk | fixed (on the first profiler request, see below) |
| N-11 any gen2 collection counts as the forced one | fixed |

No item was "not a bug". No protocol message changed, so `protocol.ts`, `PROTOCOL.md` and the golden files are unchanged.

## N-02
* `RuntimeViews.LargeAllocations` adds up every large allocation; `InsightInput.LargeAllocs` is now those totals
  (`LargeAllocTotals`), not rows. The `alloc.large` page itself is unchanged.
* If the allocation record limit cut the list, the rate is taken over the recorded time, not the whole duration.
* Files: `RuntimeViews.cs`, `EventMessages.cs`, `InsightInput.cs`, `InsightInputBuilder.cs`, `RuntimeRules.cs`.
* Test: `RuntimeViewTests.Large_allocation_totals_cover_more_than_one_page` (700); `InsightRuleTests` adapted.

## N-03
* `markers.json` entries of snapshots carry `snapshotId` (the timeline reader ignores it). Older entries are matched by
  time and name, or by time alone when exactly one entry and no other snapshot is at that time. Unsure: left alone.
* Edits keep unknown entries and properties, run under one lock and replace the file atomically.
* `SnapshotService.Rename` is no longer static.
* Files: `SnapshotService.cs`, `HostService.cs`, `HEAP_SNAPSHOT.md`.
* Test: `HeapSnapshotTests.Rename_and_delete_follow_the_marker_of_the_snapshot` (old and new files).

## N-04
* A loaded snapshot is released after 2 minutes without a query (`SnapshotService.ViewIdleLimit`).
* Dominator budget: half of the free memory, 150 MB to 1 GB, 400 MB when unknown (`HeapView.BudgetFor`).
* **Behaviour change:** with less than 800 MB free, a heap that used to get retained sizes may now be told they are not
  computed. A tree cached on disk is still loaded.
* Files: `SnapshotService.cs`, `HeapViewRetention.cs`, `HeapViewLeaks.cs`, `RETENTION.md`.
* Tests: `RetentionTests.The_dominator_budget_follows_the_free_memory_within_bounds`,
  `HeapSnapshotTests.A_snapshot_nobody_asks_about_is_released_and_loads_again`.

## N-05
* `KHeapReader.ValueHeads()` reads length and hash through a 64 KB block; only the 20 shown strings are read singly.
* `bool[]` instead of `HashSet<int>` in `TopRetained` and `DominatorRows`.
* Files: `KHeap.cs`, `HeapViews.cs`, `HeapViewRetention.cs`.
* Test: `HeapSnapshotTests.Value_heads_read_in_blocks_match_single_reads`; the existing golden tests are unchanged.

## N-06
* New `Heap/DumpFiles.cs`: the host holds `capture.lock` exclusively while its dump exists. Abandoned dumps of all
  workspaces are removed. A dump without a lock file (older host) only after 15 minutes.
* The host learns the data folder from requests, so "at host start" means: on `env.check` with `dataDir`,
  `session.list`, `snapshot.list` and `snapshot.take`.
* **Anyone who adds another dump writer must claim the folder first** (`DumpFiles.Claim`).
* Files: `DumpFiles.cs`, `ClrMdSource.cs`, `SnapshotService.cs`, `HostService.cs`, `HEAP_SNAPSHOT.md`.
* Test: `HeapSnapshotTests.Abandoned_dumps_are_removed_but_not_the_one_a_running_host_writes`.

## N-11
* `InducedCollection` (in `SnapshotService.cs`) accepts a gen2 `GCStart` with an `Induced*` reason. Fallback: a
  blocking gen2 with another reason, only after the 10 s timeout passed without an induced one.
* Files: `SnapshotService.cs`, `HEAP_SNAPSHOT.md`.
* Tests: `HeapSnapshotTests.Only_an_induced_gen2_collection_counts_as_the_forced_one`,
  `The_forced_collection_of_a_real_app_is_reported_as_induced` (live, Linux and Windows CI).

## Verification
* Local, Linux (.NET 10 SDK, 8 runtime): `dotnet test --filter 'Category!=Perf'`: 373 passed, 21 skipped.
* No TypeScript file changed, so `tsc` and vitest were left to CI. CI: see the last `ci-check` run of the branch.
* No file outside the profiler was changed.

## Still unverified (needs Windows and the real UI)
* Ending the host in Task Manager during a dump-based snapshot, then reopening the profiler. The default source on
  Windows is PSS, which writes no dump file.
* The exclusive lock between two real host processes (the test holds it inside one process).
* Timeline markers in the UI after rename and delete.
* The message for a heap over the budget on a PC with little free memory; reload time of a released snapshot.
* How much faster the heap summary is on a slow disk.

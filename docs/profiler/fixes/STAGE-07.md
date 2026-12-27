# Profiler fixes, stage 07: sessions and the disk quota

Branch `agent/pfix-07-sessions`, based on `agent/pfix-06-frontend` at `aea377e`.

| Item | Status |
|---|---|
| P-19 sessions deleted silently; no pin; unreadable `session.json` deleted first | fixed |
| N-12 the quota could delete a session another window is analysing | fixed (time limit, see below) |

Both were confirmed in the code. N-12 had one nuance: a session was already locked while its analysis was being *built*,
but not while another window read the finished cache.

## P-19
* `SessionStore.EnforceQuota` reports what it deleted (sessions and quick snapshots) once. The host sends
  `sessions.evicted` at `session.start`, after a recording and after `snapshot.take`. The CLI `collect` prints the same
  event as a JSON line.
* UI (`session/evictions.ts`): a warning that stays until dismissed, with "Open Sessions"; the rows leave the list.
* Pin: `session.pin`, optional `Session.pinned`. Stored as a `.pinned` **marker file**, not in `session.json`, because a
  recording and an analysis rewrite that file, and a pin must survive a damaged one. CLI: `sessions pin|unpin --session id`.
* Disk use: optional `usedBytes` in `session.list` (all workspaces, quick snapshots included). The Sessions view shows it.
* Unreadable `session.json`: dated by the folder (earlier of creation and write time). It is only deleted if the folder
  also has `trace.nettrace`, so a foreign `session.json` under the CLI's `--out` is never removed. Before, such a folder
  was the first to go.

## N-12
* `.used` marker in a session or quick-snapshot folder, updated by `SessionStore.Open` (open, analyse, query, insights)
  and `SnapshotStore.Find` (heap queries; a session's snapshot marks the session). The quota skips it for 30 minutes
  (`SessionStore.InUseFor`). `.lock` is still respected. Listing does not mark.
* A time mark needs no cleanup after a crash; it just expires.

## Behaviour changes and limits
* A window that only *shows* a result and sends no request for more than 30 minutes is not protected. Pin what matters.
* Recordings opened in the last 30 minutes are kept, so usage can stay above the quota for that long.
* Pinned sessions count toward the quota. If they alone exceed it, every other session that is not in use gets deleted;
  the Sessions view then says "Over the limit".
* Quick snapshots cannot be pinned. A manual Delete still removes pinned or in-use sessions (the user asked for it).
* Check-then-delete is not atomic: another window opening a session in that instant can still lose it.
* The Memory page is not refreshed by the event itself (it reloads after its own snapshot).
* Not changed: the CLI still uses the default 2048 MB quota on `--out` (there is no `--quota-mb`).
* An IDE with this change needs the matching host (`session.pin`, capability added).

## Tests added
* `StoreTests.cs`: order across workspaces and snapshots with one report; pin; in-use and expiry; snapshot reads;
  unreadable and foreign `session.json`; `usedBytes`.
* `CaptureTests.cs`: a real recording sends the event and spares the pinned session.
* Golden: `session.pin.*`, `sessions.evicted.event.json`; `pinned` / `usedBytes` in the session files.
* `tests/profiler/sessionsEvictions.test.ts`; `protocolGolden.test.ts` extended.

## Files
`tools/ProfilerHost.Core/`: `Store/SessionStore.cs`, `HostService.cs`, `Protocol/Messages.cs`,
`Capture/{Recording,CaptureEngine}.cs`, `Heap/SnapshotService.cs`. `tools/ProfilerHost/Cli.cs`.
`src/features/profiler/`: `host/protocol.ts`, `session/{evictions,service}.ts`, `store/sessionsStore.ts`,
`model/quota.ts`, `views/SessionsView.tsx`, `strings.ui.ts`. `docs/profiler/PROTOCOL.md`, tests. No shared file changed.

## Verification
* Local, Linux: `tsc --noEmit` clean; `tests/profiler` 396 passed; `dotnet test` for Store, Golden, HeapFormat,
  Hardening and the new capture test passed. (Two Hardening tests failed once with "Only about 204 MB of memory is
  free" while other work ran, and passed on the rerun.) CI: see the last `ci-check` run of the branch.

## Still unverified (needs Windows and the real UI)
The notification, the pin button and badge, the disk-use bar, two IDE windows sharing one data folder, and marker files
and folder times on NTFS.

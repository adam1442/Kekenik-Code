# Git integration

Code: `src/features/git/` (CLI service, tool windows, editor contributions). Real-git tests: `tests/gitIntegration.test.ts`.

## In the editor

| What | How |
| --- | --- |
| Change markers (gutter, overview ruler, minimap) | automatic; click a marker to roll back, diff or copy the old text |
| Next / previous change | Ctrl+Alt+Shift+Down / Up |
| Roll back the changed lines under the selection | Ctrl+Alt+Z with the editor focused (no change there → the whole file, with confirmation) |
| Commit this file, diff, stage hunks | editor context menu ▸ Git, or the tab menu |
| Blame (column, inline, CodeLens) | follows the live buffer: edited lines read “Not committed yet” |
| Conflicts | Accept Current / Incoming / Both above each block; saving a file without markers offers **Mark Resolved** |

## Behaviour worth knowing

- Unsaved buffers are saved before any operation that reads or overwrites the working tree, and when the Commit window is
  opened with Ctrl+K. Buffers whose file also changed on disk are never saved automatically.
- A file staged with **Stage Hunks** is marked *partial* in the Commit window and is committed exactly as staged.
  “Stage (git add)” includes the whole file again. The mark lasts for the current app session.
- Paths given to mutating commands are literal (`a[1].cs` is not a glob).
- Stage Hunks and Create Patch skip binary and non-UTF-8 files, because a text patch would corrupt them.

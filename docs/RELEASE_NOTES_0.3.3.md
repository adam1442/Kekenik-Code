# Kekenik Code 0.3.3

## Fixes

- **Completion: snippets no longer pollute member lists.** After `.`, `?.`, `::` or `->` (for example `Console.`) only the members of the receiver are listed.
  Live templates (`prop`, `cw`, `ctor`, `for` …) and server-side snippet items are now offered only where a statement or member can start, and never inside
  comments (`//`, `/* */`) or string literals (regular, verbatim, raw).
- **Postfix templates (`.if`, `.var`, `.cw` …) are no longer offered on type names and namespaces** (`Console.`, `Math.`, `string.`, `System.IO.Path.`,
  classes declared in the same file). They still appear after values (variables, properties, call results, literals).
- **Close Project now closes everything.** Returning to the Welcome screen closes every editor tab (asking about unsaved changes first; *Cancel* keeps the
  project open), disposes all documents and editor models, stops the debugger, running and building processes, terminals, the language server and
  hot reload sessions, and clears search results, usages, navigation history, diagnostics, binding errors, build/publish output, run sessions, Git commit/log
  state, dependency results, project properties, the Explorer tree and selection, and old notifications. The Welcome screen starts clean for the next project.
- **Opening another project always starts from a clean state** (File ▸ Open, Open Recent, drag & drop, the project dropdown, Welcome list): the previous
  project is closed completely before the new one loads, so no tab or panel of the old project can survive.

## New

- **Recent projects in the project dropdown** (the project name at the top of the window): the five most recent projects are listed with their coloured badge.
  Choosing one asks *“Do you want to close the current project and open …?”*; after you confirm, the current project is closed completely and the chosen one is
  loaded. A project whose folder no longer exists is removed from the list with a notice instead of closing the current one.
- **File ▸ Open Recent** asks for the same confirmation when a project is already open.
- **Welcome screen:** the recent-projects list shows the same coloured two-letter project badge as the title bar instead of a plain icon.

## Performance / robustness

- Live-template completion is cheaper: the merged template list is cached, and the lexical check only reads the text before the caret (and is skipped in very large files).
- File watchers that served a closed project (or closed files) are released instead of accumulating for the whole session; all editor models of the closed
  project are disposed immediately, which frees memory on low-end machines.
- A project that disappeared from disk can no longer take down the open project when chosen from the recent lists.

## Internals

- `features/editor/intelligence/memberAccess.ts` — line-local member-access / comment / string detection used by the snippet provider and the LSP adapter.
- `features/postfix/typeExpr.ts` — type / namespace expression detection for postfix templates.
- `features/project/workspaceClose.ts` — the single "close everything" routine; `switchWorkspace()` in `workspaceOpen.ts` implements confirm-then-switch.
- `ui/ProjectBadge.tsx` — shared coloured project badge (toolbar, dropdown, Welcome); menu items accept a `badge`.

# Kekenik Code 0.4.0

## Highlights
- Smart Completion: smarter C# completion that runs entirely on your PC.
- Optional local AI model for inline completion.
- Deeper Git integration and many data-safety fixes.
- Static XAML binding and command analysis.

## Smart Completion (new, on by default)
Settings > Editor > Smart Completion
- Ranks the completion list by what you actually pick.
- Learns your coding style (braces, var, naming and more) and applies it to generated code. Respects .editorconfig.
- Grey ghost text for common patterns: guard clauses, INotifyPropertyChanged properties, commands, repeated code.
- Tab accepts, Ctrl+Right accepts a word, Alt+] / Alt+[ cycle, Esc dismisses.
- View, reset or export the learned data (counters only, no source code).
- Optional project index with a memory limit (off by default). Learning and indexing pause in Power Save Mode.

## Local AI model (new, optional, off by default)
- One-click, resumable and SHA-256 verified download of the llama.cpp engine and models, or copy/import your own .gguf.
- Model page: size, licence, RAM estimate and measured speed, free-RAM warning, connection test.
- Server listens on 127.0.0.1 only with an in-memory key, starts on demand and stops when idle.
- Uses related project declarations as context and rejects made-up members after "x.".

## Git
- Autosave before Git operations; blame and CodeLens follow unsaved text.
- Change markers in the overview ruler and minimap, next/previous change, roll back lines.
- Commit File, Show Diff and Stage Hunks in editor and tab menus; Mark Resolved on save; Jump to Source in diffs.
- Fixed: commit failing for staged renames and deletions; rollback of a[1].cs also discarding a1.cs.
- Fixed: push to a differently named remote branch pushing the wrong local branch.
- Fixed: commit dropping Stage Hunks selections; message-only amend including unchecked staged files.
- Fixed: Stage Hunks / Create Patch damaging CRLF, BOM and non-UTF-8 files.
- Fixed: conflict, gutter rollback, revert, stale blame and folder-switching problems.
- Fixed: revision text read as a git option; unsafe ref names typed into the terminal on auth retry.
- Fixed: diff views with zero height, hidden load errors, lost diff edits and merge results overwritten by stale buffers.

## XAML and Binding Errors
- Bindings are now checked without running the app: missing paths with "Did you mean" hints, unknown ElementName, broken Command bindings.
- Source and kind filters, Rescan, and a combined status-bar badge.

## File safety
- External changes are never overwritten without asking; autosave skips changed or deleted files and no longer formats.
- Edits made during a save are no longer lost; saves are queued per file.
- Asks before characters are lost to the file encoding.
- Atomic writes that keep file attributes and permissions.
- Explorer delete uses the Recycle Bin.
- Safer hot exit, rename/move of unsaved files, and LSP create/rename.
- Fixed false "File deleted on disk" warnings and missed external changes.

## Search, formatting and encodings
- Find and Replace in Files handle UTF-16 and Windows-1256 like the editor.
- Each format-on-save option works on its own; trailing whitespace is trimmed except inside verbatim and raw strings.
- Reload keeps the line endings found on disk.

## Appearance
- One grouped Light/Dark theme list in Appearance replaces the Themes page.
- Rider colors for XAML, inlay hints and CodeLens.

## Performance and reliability
- The desktop build loads features on demand instead of parsing one large file.
- Lower memory and CPU use in file watching, file indexing and Git output handling.
- The Roslyn language server version is pinned and verified; updating to the newest is opt-in.
- Profiler: the runtime's idle thread is no longer counted as your code.
- The app version now always matches the release version.

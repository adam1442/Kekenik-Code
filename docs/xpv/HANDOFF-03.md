# XAML preview fixes — handoff 03 (resources and freshness)

Branch `agent/xpv-03-freshness` (from `agent/xpv-02-performance`). Last code commit: "a zero height is omitted from the element".
CI run [52116734090](https://github.com/adam1442/Kekenik-Code/actions/runs/52116734090): **success** (all jobs, including Windows with the real host and `tests/e2e/previewHost.e2e.ts`).

## Done (all findings confirmed in the code; none was reproduced in a running IDE on Windows)

| Task | What changed | Test |
|---|---|---|
| NF-01 | `requestBuilder` walks App.xaml's merged graph; the host answers with `dependencyFiles` (every dictionary loaded or tried, cached ones too) and the manager tracks them for saves and the identical-request check | `requestBuilder.test.ts`, sessions checks, e2e |
| NF-02 + XP-05 | `Rendering/DictionaryCache.cs`: ≤192 entries / 8 M characters, entries of the running render are never evicted. An entry is checked against its own buffer/file, merged dictionaries (transitive), source files, pictures, and — if it uses `StaticResource` — everything merged before it plus the theme. Unresolved references are not cached | `DictionaryCacheTests.cs`, e2e |
| XP-04 | Unsaved `.xaml` buffers are always sent (`sourceBuffers`); the host reads them first (App.xaml, ThemeMode, dictionaries). The cache is per-buffer, not "any buffer". Typing mode re-renders visible dependants (debounced); closing a dirty dictionary re-renders them | sessions checks, e2e |
| XP-16 | The manager subscribes to `workspaceWatcher` while sessions exist (300 ms collection): dependencies, source files, the previewed file (not in Manual mode), and pictures/fonts below the project. New reason `external` lets a running render finish, so an editor save is not rendered twice | sessions checks |

## Skipped
Nothing.

## Behaviour changes worth knowing
- `onContent` moved to the session-lifetime subscriptions, so `resources().listeners` with only hidden sessions is now 4 (was 2). It is still 0 without sessions.
- `SourceCatalog.Signature` no longer includes buffers; `SourceExpansionTests` was updated.
- The four tasks share the same files and were committed together.

## Changed files
- `src/features/xaml/preview/`: `manager.ts`, `requestBuilder.ts`, `runtime.ts`, `protocol.ts`, `requestBuilder.test.ts`
- `tools/XamlPreviewHost/`: `Protocol/Dto.cs`, `Rendering/{DictionaryCache,ResourceLoader,Renderer,SourceTypes,PreprocessModels,XamlPreprocessor,XamlPreprocessor.Attrs}.cs`
- `tools/XamlPreviewHost.Tests/`: `DictionaryCacheTests.cs`, `SourceExpansionTests.cs`, csproj
- `tests/e2e/previewHost.e2e.ts` (2 new cases), `scripts/xaml-preview-sessions-checks.ts`, `docs/XAML_PREVIEW.md`, `docs/XAML_PREVIEW_PROTOCOL.md`

## CI note
In run 52114676653 the first Windows attempt failed in `ProfilerHost.Tests.CpuAccuracyTests.CpuRatio_splits_75_25_and_points_at_the_source(net8.0)`, a CPU timing test outside this work; it passed on re-run and in run 52116734090. It looks flaky (for the profiler agents).

## Known limits
- A changed font file may need *Restart host* (WPF caches fonts per process). Fonts are not part of the dictionary cache check.
- Pictures that are not rewritten by the preprocessor (`Setter Value="a.png"`, property-element text) are not tracked by the dictionary cache (same limit as handoff 02).
- A cached dictionary does not repeat its warnings or placeholders (as before).
- A dictionary that lies outside the workspace gets no watcher events.
- The `workspaceWatcher` wiring in `runtime.ts` and the App.xaml walk on a real `WpfProject` have no UI test (no browser here); manager and walker are tested with fakes.

## Still needs a manual test on real Windows (ideally a weak PC)
1. Save a dictionary that only App.xaml merges (e.g. `Themes/Colors.xaml`): the open preview updates, once.
2. A large app (30+ dictionaries): the second render is clearly faster than the first.
3. *While typing*: edit a brush in a dictionary beside an open view; then close it without saving — the preview returns to the saved value.
4. `git checkout` another branch with a preview open: it updates; replace a picture or font in Explorer.
5. A build or a tool writing many pictures into the project: no render storm.

## Notes for the next agent
- `BuiltRequest.depFiles` holds dependency paths (missing ones too) so that a newly created file defeats the identical-request check.
- Anything new that a parsed dictionary reads from disk must go into its cache entry (`Sources` or `Assets`), or it goes stale.
- Read files a request controls through `catalog.Buffer(path)` first.

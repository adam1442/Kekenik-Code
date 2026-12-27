# XAML preview fixes — handoff 04 (rendering fidelity)

Branch `agent/xpv-04-fidelity` (from `agent/xpv-03-freshness`). Last code commit `9519c06`.
CI run [52122656550](https://github.com/adam1442/Kekenik-Code/actions/runs/52122656550): **success** (see "CI" below).

## Done
| Task | Confirmed | What changed | Test (`tests/e2e/previewHost.e2e.ts`) |
|---|---|---|---|
| NF-06 | on Windows (white background, black text; run 52120271568) | A root `<Window>` is renamed by the preprocessor to the stand-in `PreviewWindow`, which is inside the rendered tree. A project class derived from `Window`, and `Page`, stay outside: their DynamicResource brushes are repeated on the host. A `Page` root also crashed on `Page.WindowWidth` (found by the new case) | NF-06 |
| XP-06 | on Windows | `AncestorType=Window`, `{x:Type Window}` and `TargetType=Window` point at the stand-in (`WindowRewriter.cs`), in the document, App.xaml, dictionaries and source controls | XP-06 |
| XP-07 | on Windows | NameScope and Window styles work through the stand-in. Compiled Window styles (Fluent) contribute appearance setters; Fluent's transparent backdrop becomes `WindowBackground` | XP-07, template/BasedOn case |
| NF-08 | on Windows (no warning) | Warning only. Raising `Loaded` by hand would run project handlers and still capture the first animation frame | NF-08, `FidelityTests.cs` |
| XP-23 | in code (no separate failing Windows run) | `d:X` replaces `X` (attribute, property element, content for Content/Text/ItemsSource) for every settable property; promoted values get the same value rules (relative pictures, UNC) | XP-23, `FidelityTests.cs` |
| XP-27 | in code (no separate failing Windows run) | Element rectangles are intersected with the visual clips of the element and its ancestors; empty ones are dropped | XP-27 |

## Skipped
Nothing.

## Behaviour changes worth knowing
- The Window is now an element of the map (type `Window`): clicking empty space selects it and it ends every hit chain / breadcrumb.
- Anything clipped away (scrolled out, outside the view) has no rectangle, so it cannot be hovered or selected on the picture. One case of handoff 03's dictionary test now uses 133 instead of 333 for this reason.
- With a Fluent theme the window now gets the theme's foreground and window brush (before: white, even in Dark).

## CI
Run 52122656550: **success**, all jobs, including Windows with the real host, `--selftest` and all e2e cases. In its first attempt the `.NET 10` fixture job failed in
`ProfilerHost.Tests.CpuAccuracyTests.CpuRatio_splits_75_25_and_points_at_the_source(net8.0)`, the flaky CPU timing test already noted in handoff 03 (this branch changes no profiler file); it passed on re-run.

## Known limits
- Controls compiled into project or library DLLs that bind `AncestorType=Window` in their own BAML still find nothing.
- A compiled Window style's template is not applied (a template cannot move to another type); templates written in XAML text work.
- `BasedOn={x:Type Window}` in a dictionary that merges Fluent *itself*, with `ThemeMode` unset, is parsed before the Fluent style is bridged: `BasedOn` is ignored with a warning.
- Project `Window` subclasses as root keep the old path; an explicit style with `TargetType="Window"` no longer applies to them (the type reference is rewritten).
- `Setter Property="Window.X"` is not rewritten.

## Changed files
- `tools/XamlPreviewHost/Rendering/`: new `PreviewWindow.cs`, `WindowRewriter.cs`, `DesignPlan.cs`, `LoadedAnimations.cs`; `XamlPreprocessor.cs`, `XamlPreprocessor.Attrs.cs`, `RootHost.cs`, `Renderer.cs`, `HitTester.cs`, `ResourceGallery.cs`
- `tools/XamlPreviewHost.Tests/`: `FidelityTests.cs`, csproj
- `tests/e2e/previewHost.e2e.ts`, `docs/XAML_PREVIEW.md`, `docs/XAML_PREVIEW_PROTOCOL.md`

## Still needs a manual test on real Windows
1. Your own MainWindow with a custom chrome style (`WindowStyle=None`, `AllowsTransparency`, `WindowChrome`): looks as expected.
2. A Fluent app in Light, Dark and System: window background and text are readable.
3. Click empty window space and the breadcrumb: `Window` is selected and revealed.
4. A long ScrollViewer: hover/click only hit what is visible.
5. `d:ItemsSource` / `d:Visibility` on real project views.

## Notes for the next agent
- `PreviewWindow` needs a property (with its own DP) for any Window XAML attribute it does not have yet; never `AddOwner` a Window DP (its callbacks cast to `Window`).
- Unit-testable logic of this work is WPF-free: `WindowRewriter`, `DesignPlan`, `LoadedAnimations`.

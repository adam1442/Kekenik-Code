# XAML preview fixes — handoff 05 (security, trust and assemblies)

Branch `agent/xpv-05-security` (from `agent/xpv-04-fidelity`). Last code commit `d46dffa`.
CI run [52128531434](https://github.com/adam1442/Kekenik-Code/actions/runs/52128531434): **success** (all jobs, including Windows with the real host and `tests/e2e/previewHost.e2e.ts`).
The earlier run 52126983391 failed only in the `.NET 10` fixture job: `ProfilerHost.Tests.CpuAccuracyTests.CpuRatio_splits_75_25_and_points_at_the_source(net8.0)`,
the flaky profiler timing test of handoffs 03 and 04 (no profiler file is changed here; it passed in the next run).

## Done (all findings confirmed by reading the code)

| Task | What changed | Test |
|---|---|---|
| XP-08 | A "No" is remembered until the app closes (`trust.ts`); two renders share one dialog. Only **Confirm…** clears it. The button is also offered when only a referencing project was declined, or without placeholders | `trust.test.ts` |
| XP-09 | Restricted preview keeps `ObjectDataProvider` (`GetValues`, `ObjectType={x:Type sys:Enum}`, one `x:Type`) and `XmlDataProvider` (inline `x:XData`, no `Source`). `trusted` is **not** sent as `isTrusted()`. Inline XML is loaded synchronously and no longer rewritten as XAML | `XamlSafetyTests.cs`, e2e XP-09 |
| XP-12 | New `Rendering/XamlSafety.cs`: `x:FactoryMethod` / `x:Arguments` objects removed; `clr-namespace` / `x:Static` / `x:Type` limited to safe framework assemblies and namespaces; `Assembly.Load` only for those (trusted: also runtime and project dependencies). Also closed a bypass found on the way: `mc:AlternateContent` / `mc:ProcessContent` hid content from the old deny-list | `XamlSafetyTests.cs`, e2e XP-12 |
| XP-11 | Restricted Mode message, `trust.ts` comment, `trusted` field comments, host warnings (they no longer say the *workspace* is not trusted). Process guard unchanged | `restricted.test.ts` |
| XP-22 | A modern .NET output wins over net4x; a note for net4x (loading is still tried); `deps.json` and `runtimes/` through `AssemblyDependencyResolver` (`Rendering/DependencyAssets.cs`) | `requestBuilder.test.ts`, `DependencyAssetsTests.cs` |

## Skipped
Nothing.

## Behaviour changes worth knowing
- In a restricted preview, types of `System.IO`, `System.Diagnostics`, … are not available even from framework assemblies.
- `x:Static` / `x:Type` element forms need `Member=` / `TypeName=`.
- "Restricted" means `trusted:false`, which is every render without confirmed assembly loading.

## Known limits
- Still a text-level mitigation, not a sandbox. Pack URIs naming another assembly in `Setter Value` or property-element text are not checked.
- **Confirm…** forgets every "No" of the session, not only that project's.
- Native libraries (`runtimes/*/native`) are not resolved.
- A stale modern output is preferred over a newer net4x one. Compatibility of a newer TFM with the host runtime is not checked.
- Old-style (non-SDK) projects that output straight into `bin\Debug` are still reported as not built, without the net4x note.

## Changed files
- `src/features/xaml/preview/`: `trust.ts`, `requestBuilder.ts`, `placeholderAction.ts`, `PreviewView.tsx`, `manager.ts`, `hostClient.ts`, `protocol.ts`, `requestBuilder.test.ts`, new `trust.test.ts`, `restricted.test.ts`
- `tools/XamlPreviewHost/`: new `Rendering/{XamlSafety,DependencyAssets}.cs`; `Rendering/{XamlPreprocessor,XamlPreprocessor.Attrs,XamlLoader,TypeResolver,AssemblyContext,AssemblyStatus,PreprocessModels,Renderer}.cs`, `Protocol/Dto.cs`
- `tools/XamlPreviewHost.Tests/`: `XamlSafetyTests.cs`, `DependencyAssetsTests.cs`, csproj
- `tests/e2e/previewHost.e2e.ts` (2 new cases), `docs/XAML_PREVIEW.md`, `docs/XAML_PREVIEW_PROTOCOL.md`

## Still needs a manual test on real Windows
1. Answer "Cancel" to the assembly question, then save several times: no dialog. **Confirm…** asks again (also for a library with a referencing app).
2. Your own views with `{x:Static}`, enum ComboBoxes and `sys:` resources in a restricted preview: no unexpected "removed" warnings.
3. A trusted project using NuGet packages with `runtimes/` assets (e.g. `System.IO.Ports`) and third-party controls (MaterialDesign, MahApps): still load. CI has no such package.
4. A project targeting `net48;net8.0-windows`, and one targeting only `net48`: the right output is used and the note is readable.
5. The Restricted Mode message in an untrusted folder.

## Notes for the next agent
- Any new way XAML can name a type or run code must go into `XamlSafety.cs` (WPF-free, unit-tested on Linux).
- `TypeResolver.Restrictive` and `CanLoad` are set per render in `Renderer.cs`.

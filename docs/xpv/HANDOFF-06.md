# XAML preview fixes — handoff 06 (user experience, low-end mode, release)

Branch `agent/xpv-06-ux` (from `agent/xpv-05-security`). Last code commit `87b8418`.
CI run [52131989239](https://github.com/adam1442/Kekenik-Code/actions/runs/52131989239): **success** (Windows e2e: 29 passed, 4 skipped, incl. the 2 new cases). In its first attempt the `.NET 10` fixture job failed in the known flaky `ProfilerHost.Tests.CpuAccuracyTests.CpuRatio_splits_75_25…` (no profiler file changed here); it passed on re-run.
`build-windows-portable` dispatched on `bcc2f3a`: [52130994536](https://github.com/adam1442/Kekenik-Code/actions/runs/52130994536) **success** (publish with ReadyToRun, `--selftest`, ZIP assert). The release workflow was **not** dispatched.

## Done
| Task | What changed | Test |
|---|---|---|
| XP-24 | Preview host steps in both portable workflows are required (exe check, `--selftest` with 120 s limit); `assert-portable-zip.ps1` requires exe, dll, runtimeconfig | workflow validation, portable run |
| XP-25 | `PublishReadyToRun=true` in those two publish steps | portable run |
| XP-19 | Render dpi = 96 × min(2, dpr) × DPI setting (1× in Power Save), limited by the picture cap and 4096 px; CSS size from `cssScale`; Save / Copy resize to layout × DPI setting | `ux.test.ts`, e2e |
| XP-20 | `zoom.ts` + `viewGeometry` shared by toolbar, keys and canvas | `ux.test.ts` |
| XP-17 | `selection.ts`: x:Name → tracked position → tag path | `ux.test.ts` |
| XP-18 | `rangeTracking.ts` + Monaco decorations (`runtime.ts`); prefix/suffix remap only when nothing tracked survives | `ux.test.ts` (fake editor) |
| Low-end | Debounce = max(setting, last render, capped 5 s); typing renders 1×, sharp render after a pause; a save drops the pending typing render | `ux.test.ts` |
| Binding errors | `Util/BindingErrorLog.cs`, attached in `Renderer.cs` | `BindingErrorLogTests.cs`, e2e |

## Skipped
Nothing.

## Decisions
- "Low-end" adds no mode. Power Save Mode already turns *While typing* into *On save*, so the adaptive debounce and 1× typing renders apply to typing mode in general; Power Save additionally renders everything 1×.
- The debounce cap of 5 s (the setting's maximum) stops a slow cold render from stalling the next refresh.

## Changed files
- `.github/workflows/{build,release}-windows-portable.yml`, `scripts/assert-portable-zip.ps1`, `packaging/README-portable.txt`
- `src/features/xaml/preview/`: `manager.ts`, `runtime.ts`, `requestBuilder.ts`, `imageBudget.ts`, `viewMath.ts`, `Canvas.tsx`, `Toolbar.tsx`, `Crumbs.tsx`, `exportImage.ts`, new `selection.ts`, `rangeTracking.ts`, `zoom.ts`, `ux.test.ts`
- `tools/XamlPreviewHost/`: `Rendering/Renderer.cs`, new `Util/BindingErrorLog.cs`; tests + csproj
- `tests/e2e/previewHost.e2e.ts`, `docs/{XAML_PREVIEW,XAML_PREVIEW_PROTOCOL,BUILD,WINDOWS_TEST_CHECKLIST}.md`

## Not covered by automated tests
- The Monaco decoration wiring, Canvas / Toolbar and the PNG resize in the webview (no browser here).

## Still needs a manual test on real Windows
See "XAML preview — weak PC and release checks" in `docs/WINDOWS_TEST_CHECKLIST.md` (9 steps), plus the lists in handoffs 01–05.

## Notes for the next agent
- `docs/DECISIONS.md` still describes the preview host as optional in CI (not edited, per the rules).
- At 2× a picture takes up to 4× the memory and PNG time of before; if weak PCs with 150–200 % scaling feel slow, lower the limit in `fullDensity`.
- Binding errors are collected only during the render call.

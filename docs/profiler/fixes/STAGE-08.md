# Profiler, stage 08: advanced launch options (feature)

Branch `agent/pfix-08-launch-options`, based on `agent/pfix-07-sessions` at `cec28c9` (its CI was green).

| Item | Status |
|---|---|
| Command line arguments | done |
| Environment variables | done |
| launchSettings.json profile (`Project`: `commandLineArgs`, `environmentVariables`, `applicationUrl`) | done |
| Persisted per workspace (per project inside it) | done |
| Secrets not stored or logged beyond need; default unchanged | done (limits below) |

Confirmed first: `recorder.ts` sent `args: null, env: null`, and the Run-window path passed neither. The host already
applied both, so only `hideArgs` was added to it.

## Behaviour
* A collapsed **Advanced launch options** section on the start screen, in Simple and Advanced mode, for project targets
  only. It is not shown or used when attaching to a running app.
* Both start paths get the options: the Run window (most presets) and the suspended host launch (Startup).
* Order: `applicationUrl` (as `ASPNETCORE_URLS`), then the profile's variables, then typed variables. Names are compared
  ignoring case. Typed arguments, when not empty, replace the profile's. `DOTNET_DiagnosticPorts` and
  `DOTNET_EnableEventPipe` are dropped.
* **With a profile the working directory is the project folder** (as the Run button does, and web apps need it for
  `wwwroot`). Without one it is still the output folder.
* No profile is chosen by default (unlike `dotnet run`, which takes the first one).
* A chosen profile that is gone fails the recording before the build (`E_LAUNCH_PROFILE`, raised by the IDE only).
* Empty options: the requests and the launch are the same as before.

## Secrets
* `session.start` has a new optional `hideArgs`: `session.json` then gets only the program's path as
  `target.commandLine`. Attach by the user is unchanged.
* The Run window label shows `dotnet "App.dll" …`, without the values.
* Of a profile only the name is persisted; the file is read at each recording.
* **Limits:** typed arguments and variables are plain text in localStorage (the UI says so). Arguments are still visible
  in the OS process list and in the in-memory task list of the Run window, and can be inside `trace.nettrace`. An app can
  print them into `app-output.log`. An older host ignores `hideArgs`.

## Other limits
* `%VAR%` and `$(...)` in profile values are not expanded (`dotnet run` expands `%VAR%`).
* Typed arguments are split with the Run configurations' `splitArgs` (so `--x="a b"` is split wrongly, as there).
  Profile `commandLineArgs` are split with .NET's command line rules.
* `launchBrowser` / `launchUrl` are ignored. The Run configuration's own `args`, `env` and `urls` are not taken over.

## Files
* New: `src/features/profiler/model/launchOptions.ts`, `session/launchSettings.ts`, `views/LaunchOptions.tsx`.
* Changed: `src/features/profiler/{session/recorder,session/service,store/uiStore,host/protocol,strings.ui}.ts`,
  `views/{OverviewView.tsx,profiler.css}`, `tools/ProfilerHost.Core/Capture/Recording.cs`,
  `docs/profiler/{PROTOCOL,SECURITY,USER_GUIDE}.md`.
* Reused unchanged: `parseLaunchSettings`, `splitArgs`, `parseEnvLines`, `startCustomRun`. No shared file changed.

## Tests
* `tests/profiler/launchOptions.test.ts` (new), `recorder.test.ts` (both start paths, nothing set, missing profile).
* `CaptureTests.Hidden_arguments_and_the_environment_are_not_written_to_the_session`; golden
  `session.start.request.json` has `hideArgs`.

## Verification
* Local, Linux: `tsc --noEmit` clean; `tests/profiler` 408 passed; `dotnet test` for Golden, LaunchEnvironment and the
  two launch capture tests: 36 passed. CI for `7f37ebd`: green, Linux and Windows
  (https://github.com/adam1442/Kekenik-Code/actions/runs/52142073330).

## Still unverified (needs Windows and the real UI)
The section itself (layout, the profile drop-down, typing, RTL text), persistence across an IDE restart and a workspace
switch, a real ASP.NET app with a profile in both start paths, and variables reaching a Run-window app through the Tauri
spawn. No test runs `session/service.ts` or `session/launchSettings.ts`.

## For the next agent
* Read launch options through `savedLaunch(root, project)`, not `useProfilerUi().launch`: a recording can start before
  the panel has loaded the workspace's preferences.

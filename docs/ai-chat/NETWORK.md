# AI ▸ Network — contract between the page (TypeScript) and the Rust side

Page: `src/features/ai/network/AiNetworkPage.tsx` (lazy, Settings ▸ AI ▸ Network). Adapter: `tauriNetworkBackend.ts` (the only file that
knows command names). Pure logic (tested): `xrayParser.ts`, `routing.ts`, `doctor.ts`, `doctorRunner.ts`.

Nothing here runs while the page is closed and no chat request is made: no process, timer or listener. Built-in Xray is only started by
the user (Start button) or, when "start with the first request" is on, by the first request that needs the proxy.

## Commands (argument names as sent by JS) — to be implemented in `src-tauri/src/ai/network/`

| `NetworkBackend` method | command | arguments → result |
|---|---|---|
| `getSnapshot` | `ai_net_snapshot` | → `NetworkSnapshot` |
| `saveNetwork` | `ai_net_save` | `{config, manualUsername?, manualPassword?, clearManualAuth?}` → `NetworkSnapshot` |
| `detectSystemProxy` | `ai_net_detect_system_proxy` | → `SystemProxyInfo` (read-only: env vars, `reg query`; never changes anything) |
| `installXray` | `ai_xray_install` | → `()`; progress as event `ai://xray-progress` |
| `cancelDownload` | `ai_xray_cancel` | `{target}` → `()` |
| `importXrayZip` | `ai_xray_import_zip` | `{path}` → `()` |
| `importXrayLinks` | `ai_xray_import_links` | `{text}` → `XrayImportResult` |
| `importXraySubscription` | `ai_xray_import_subscription` | `{url, useProxy}` → `XrayImportResult` (the page never downloads anything: CSP) |
| `importXrayJson` | `ai_xray_import_json` | `{name?, json}` → `XrayImportResult` |
| `selectXrayProfile` / `deleteXrayProfile` | `ai_xray_select` / `ai_xray_delete` | `{profileId}` → `NetworkSnapshot` |
| `renameXrayProfile` | `ai_xray_rename` | `{profileId, name}` → `NetworkSnapshot` |
| `startXray` / `stopXray` | `ai_xray_start` / `ai_xray_stop` | `{profileId?}` / — → `XrayStatus` |
| `testXrayProfile` | `ai_xray_test` | `{profileId}` → `XrayLatencyResult` |
| `getXrayLogs` / `clearXrayLogs` | `ai_xray_logs` / `ai_xray_clear_logs` | → `string[]` (already sanitized) / — |
| Doctor probe | `ai_net_probe` | `{providerId, route: "direct" \| "proxy"}` → `ProbeSignal` (`GET /models`, key added in Rust, 20 s limit) |

Events: `ai://xray-progress` `{target, state: downloading|verifying|extracting|ready|failed|cancelled, receivedBytes, totalBytes, message, error?}`
(same shape as the engine download of `provision.rs`), `ai://xray-status` `XrayStatus`.

Shapes: `src/features/ai/network/types.ts`. Secrets (profile credentials, manual proxy user / password) are DPAPI-encrypted in
`data/secrets/` and **never** returned to the webview: `XrayProfileSummary` has host / port for display only, `hasManualAuth` is a flag.

## Rules the Rust side must keep

* Xray listens only on `127.0.0.1:<free port>`; member of the Job Object; `CREATE_NO_WINDOW`; the system proxy and the registry are never written.
* The config goes to Xray on **stdin** (`xray run -format json -c stdin:`): no plain-text config file on disk.
* Logs are sanitized before they are stored (addresses, UUIDs, passwords, tokens) and never contain the link.
* `ai_http_start` route `proxy` = the proxy chosen here (system / manual / running Built-in Xray); SOCKS5 gets the host **name** (remote DNS).
* Pinned release: see `docs/ai-chat/REVIEW-agent2.md` (tag, SHA-256).

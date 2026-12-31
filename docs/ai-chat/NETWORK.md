# Network, proxy, built-in Xray, Connection Doctor

Settings ▸ **AI ▸ Network** (`src/features/ai/network/`, lazy chunk). Rust: `src-tauri/src/ai/network/`.
All HTTP happens in Rust; the webview CSP stays closed.

## Modes (`data/ai/network.json`, no secrets)

```json
{ "mode": "system", "manual": { "kind": "socks5", "host": "127.0.0.1", "port": 10808 }, "providers": { "groq": "proxy" } }
```

| mode | the proxy is |
|---|---|
| `direct` | none; per-provider policies are ignored |
| `system` (default) | environment variables or the Windows proxy settings (read only) |
| `manual` | HTTP or SOCKS5; `127.0.0.1:10808` is suggested (v2rayN). No proxy password |
| `xray` | the built-in Xray |

Without the file, a `"proxy"` entry of `providers.json` becomes a manual HTTP proxy.

## Routing

Policy per provider: `auto` (absent), `proxy` ("Always proxy"), `direct` ("Never").

* **Auto:** direct first. After a 403, a connection failure, or no response headers within 25 s (only when a proxy is
  available), the same request is repeated through the proxy. A working proxy is remembered per provider for 6 h.
  A blocked connection often just hangs, hence the time limit; a repeated request may then count twice against a quota.
* **Always proxy:** never sent directly. No usable proxy = a clear error.
* **Never:** never sent through a proxy.
* `local` and `http://` (this PC / LAN) providers are always direct.

The TypeScript router plans (`remote/route.ts`); Rust decides again (`network/config.rs::resolve`), so a mistake in the
webview cannot override a policy. With SOCKS5 and Xray the **host name** goes to the proxy (remote DNS); an HTTP proxy gets
it in `CONNECT`. A change of settings reaches a running router at its next request (`networkChanged()`).

## Built-in Xray

* Official `XTLS/Xray-core` **v26.12.31**, `Xray-windows-64.zip`, 17 187 063 bytes, SHA-256
  `541f954e95784443e84a0fe5fd09d636d139e155273b095cd810adc008bcd4b3`, installed to `data/tools/xray/<tag>/`.
  Download, or "Import ZIP…" when GitHub is unreachable. **Only exactly this archive is accepted.**
  To move to another release: change the constants in `xray.rs` and run the ignored tests (below), because Xray removes
  old configuration forms between releases.
* One inbound: SOCKS on `127.0.0.1`, free port, random user / password per run. System proxy and registry are untouched.
* Configuration (with the secrets) goes on stdin, never to disk. No window, Job Object, stopped after 10 idle minutes,
  when the mode or selected server changes, and on exit. Starts on demand.
* Log: memory only, last 200 lines, server values and IP addresses removed.
* Latency: a temporary second instance, one `GET https://www.gstatic.com/generate_204` through it.

### Accepted input

`vless://`, `vmess://` (base64 JSON "v2rayN" form), `trojan://`, `ss://` (SIP002, legacy base64, 2022), lists of these
(plain or base64), subscriptions (`https://` only; direct or system first, then the proxy), Xray JSON (full file, one
outbound, or a list; old `vnext` / `servers` forms are converted).

| supported | refused with a reason |
|---|---|
| raw (tcp, optional HTTP header), ws, grpc, xhttp, httpupgrade | mKCP, QUIC, HTTP/2 transports |
| TLS, REALITY, Vision flow | XTLS, unprotected VLESS / Trojan to a public address |
| AEAD and 2022 Shadowsocks ciphers | stream ciphers, plugins, SSR, Hysteria, TUIC, WireGuard |

`allowInsecure` no longer exists in Xray: it is dropped with a warning and the certificate is verified.
From JSON only the outbound is used; `sockopt`, `sendThrough`, `proxySettings`, certificate / key-log file paths are removed.

Servers and subscription addresses are stored DPAPI-encrypted in `data/secrets/xray.bin`; the webview only gets name,
protocol, address, port, transport and security. A folder copied to another PC / account must import them again.

## Connection Doctor

`GET <baseUrl>/models` with the saved key, directly and through the proxy (per policy). No code, no chat.
It runs only on a click and also covers providers that are switched off.
Results: OK, Needs key, Wrong key, 403, Over quota, Timeout, DNS, TLS, No connection, Proxy failed, Server error,
Not set up; latency and a hint (`doctor.ts`).

Limit: some providers publish the model list without authentication (for example OpenRouter), so a **wrong** key can
show "OK" here and only fail on the first chat message.

## Contract (commands → Rust; argument names as sent by JS)

| command | arguments → result |
|---|---|
| `ai_net_state` | → `{config, systemProxy, xray{installed, tag, asset, status{running, port, profileId, error}}, profiles[], subscriptions[], active, storeError}` |
| `ai_net_save_config` | `{config}` |
| `ai_net_probe` | `{providerId, path: direct\|proxy}` → `{status, error: dns\|timeout\|tls\|connect\|proxy\|setup\|null, detail, latencyMs, keySent}` |
| `ai_xray_import` / `ai_xray_import_file` | `{text}` / `{path}` → `{added, errors[]}` |
| `ai_xray_subscription` | `{name, url}` (add) or `{id}` (refresh) → `{added, errors[]}` |
| `ai_xray_remove` / `ai_xray_select` | `{kind: server\|subscription, id}` / `{id}` |
| `ai_xray_start` / `ai_xray_stop` / `ai_xray_log` | — |
| `ai_xray_latency` | `{id}` → milliseconds |
| `ai_xray_install` / `ai_xray_cancel` | `{zipPath: string\|null}` / — ; event `ai://xray {received, total}` |

`ai_remote_config` additionally returns `network: {mode, proxyReady, providers}`. `ai_http_start.route = "proxy"` asks for
the proxy retry.

## Tests

`npx vitest run src/features/ai` (routing, Doctor, page). `cargo test --lib ai::` (parser with broken input, routing
decision, store, probe). With a real Xray of the pinned tag:
`KK_XRAY=<xray> cargo test --lib real_xray -- --ignored`; on Windows `KK_XRAY_ZIP=<zip> cargo test --lib the_pinned_archive -- --ignored`.

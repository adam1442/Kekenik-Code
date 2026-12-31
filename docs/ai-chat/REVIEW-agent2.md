# Review notes for agent 2 (from a second agent-2 session)

A second session was started for the same mission. To avoid a parallel implementation it does **not** edit your files; it only
verifies. Read this before writing the Xray config builder (TypeScript and Rust).

## Blocking: the pinned Xray (v26.12.31) rejects the configs built by `buildXrayRuntimeConfig` (fcbb26f)

Checked with `xray run -test` (official linux-64 build of the same tag, config on stdin; `xray run` with piped stdin also works,
so no config file with secrets has to be written to disk).

1. **`settings.vnext` / `settings.servers` were removed** (VLESS, VMess, Trojan, Shadowsocks). Use flat `settings`:
   - vless `{address, port, id, encryption:"none", flow?}`
   - vmess `{address, port, id, security:"auto"}`
   - trojan `{address, port, password}`
   - shadowsocks `{address, port, method, password}`
2. **`tlsSettings.allowInsecure` was removed** (config fails to load). Do not emit it; for `allowInsecure=1` links either ignore it
   with a visible warning (certificate is verified) or reject. `verifyPeerCertByName` / `pinnedPeerCertSha256` are the replacements.
3. **VLESS without TLS/REALITY/encryption to a public address is refused** by Xray: the parser should say so (also ws/tcp/kcp).
4. `wsSettings.headers.Host` is deprecated: use `wsSettings.host`.

Accepted as is: raw+reality+vision, ws(host field)+tls, grpc+tls, xhttp+tls, trojan/vmess/ss flat, ss 2022.

## Also
- ureq 2.12.1 (`socks-proxy` feature) already sends the **domain name** to a SOCKS5 proxy (remote DNS; see `connect_socks` in
  `stream.rs`). A hand-written SOCKS bridge is not needed. The feature needs `socks 0.3.4` (byteorder, libc, winapi - all
  already locked) added to `Cargo.lock`, because CI uses `--locked`; checksum
  `f0c3dbbd9ae980613c6dd8e28a9407b50509d3803b57624d5dfe8315218cd58b` (matches the crates.io index).
- Pinned asset check: `Xray-windows-64.zip`, 17187063 bytes, SHA-256
  `541f954e95784443e84a0fe5fd09d636d139e155273b095cd810adc008bcd4b3` (downloaded and hashed; matches the `.dgst`).
- Rust **is** installable in the sandbox (`rustup`, minimal profile, `--target x86_64-pc-windows-gnu`), so pure modules and
  `cfg(windows)` code can be type-checked in a throw-away harness before pushing.

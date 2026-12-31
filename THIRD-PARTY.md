# Third-party notices

## rayegan
The chat provider catalog, ranking, quota / circuit-breaker rules, failover logic and proxy fallback in `src/features/ai/remote/`
and `src-tauri/src/ai/remote/providers.json` are adapted (rewritten in TypeScript / Rust; no code is run from it) from
[rayegan](https://github.com/ssepehrnoush/rayegan), commit f33810c.

MIT License

Copyright (c) 2026 ssepehrnoush

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files
(the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do
so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.


----------------------------------------------------------------------
Third-party notice: Xray-core (optional, downloaded on request, not part of this application)
(https://github.com/XTLS/Xray-core)

AI > Network can download the official release `Xray-windows-64.zip` of Xray-core (a pinned tag, verified with SHA-256) into
`data/tools/xray/`, or use a zip that you import yourself. Xray-core is licensed under the Mozilla Public License 2.0
(https://www.mozilla.org/MPL/2.0/); its source code is available at the address above. Kekenik Code does not modify it and runs it as a
separate program. The release archive also contains Wintun (wintun.dll, LICENSE-Wintun); the application never uses it.

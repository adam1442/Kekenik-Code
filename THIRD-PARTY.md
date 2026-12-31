# Third-party notices

## Xray-core (not bundled)
The built-in proxy of AI > Network runs the official, unmodified [XTLS/Xray-core](https://github.com/XTLS/Xray-core) release
v26.12.31 (`Xray-windows-64.zip`), which the user downloads or imports into `data/tools/xray/`. Xray-core is licensed under the
[Mozilla Public License 2.0](https://github.com/XTLS/Xray-core/blob/v26.12.31/LICENSE); the archive carries its own licence
files (including the one of Wintun, which is not used). Source: the tag of the same name in that repository.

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

## Vazirmatn (bundled font)
`src/assets/fonts/vazirmatn-arabic-wght-normal.woff2` (Arabic subset of the variable font, from the @fontsource package) is used
for Persian text, offline. Copyright 2015 The Vazirmatn Project Authors (https://github.com/rastikerdar/vazirmatn), licensed
under the [SIL Open Font License 1.1](https://openfontlicense.org); the licence text is in
`docs/licenses/Vazirmatn-OFL.txt`.

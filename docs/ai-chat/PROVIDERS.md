# Chat providers: endpoints, limits, privacy

Checked **2026-12-31**. Free tiers change often: the catalog values are only starting points; a 429 and the rate-limit headers win.
Override anything in `data/ai/providers.json`.

| id | Base URL | Free? | Catalog limits | Privacy (short) |
|---|---|---|---|---|
| kilo | `https://ai-gateway.kilo.ai/api/v1` | yes, no key | 200 req/h per IP | upstreams may log / train |
| ovh | `https://oai.endpoints.kepler.ai.cloud.ovh.net/v1` | yes, no key | 2 req/min per IP and model | EU, not stored, not used for training |
| groq | `https://api.groq.com/openai/v1` | free plan | 10 RPM, 100 RPD, 8K TPM, 200K TPD per model | check terms |
| cerebras | `https://api.cerebras.ai/v1` | **no** ($5 trial, 30 days, card) | 5 RPM, 30K TPM, 1M TPD (gpt-oss-120b) | check terms |
| openrouter | `https://openrouter.ai/api/v1` | `:free` models | 20 RPM, 50 RPD (1000 after $10), UTC | upstream policies differ |
| nvidia | `https://integrate.api.nvidia.com/v1` | trial / prototyping | ~40 RPM (not published) | no production use |
| gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | free tier | not published; cautious guess; reset midnight Pacific | free-tier data may improve Google products |
| mistral | `https://api.mistral.ai/v1` | **no** (Free mode: API answers 402) | 60 RPM | may train unless opted out |
| cloudflare | `https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1` | 10,000 neurons/day, 00:00 UTC | 300 RPM | check terms |

## Sources
* Kilo: <https://kilo.ai/docs/gateway/api-reference>, `/docs/gateway/authentication`, `/docs/gateway/usage-and-billing`
* OVH: <https://docs.ovhcloud.com/en/guides/public-cloud/ai-machine-learning/ai-endpoints-capabilities>
* Groq: <https://console.groq.com/docs/rate-limits> (Free plan tab; third-party pages quote older 30/1000 figures)
* Cerebras: <https://inference-docs.cerebras.ai/support/rate-limits> ("Is there a permanently free tier? No.")
* OpenRouter: <https://openrouter.ai/docs/api_reference/limits>
* Gemini: <https://ai.google.dev/gemini-api/docs/rate-limits>
* Mistral: <https://docs.mistral.ai/admin/billing-usage/usage-limits> (the API quickstart page still says free API access; the usage page, which is newer, says it does not include it)
* Cloudflare: <https://developers.cloudflare.com/workers-ai/platform/pricing/>
* NVIDIA: no official limits page; secondary sources only. Trial terms: build.nvidia.com.

## Live check (2026-12-31, from the Linux sandbox, TypeScript router with a fetch transport, not the Rust one)
* Kilo anonymous: discovery, Persian streamed answer, tool call, real usage counts — worked.
* OVH anonymous: discovery and tool call worked. Several models answered 429 with `retry-after` ≈ 48,000 s from that shared IP; the router moved on.
* Providers that need a key were **not** tested against the real services (no keys).

## Not done on purpose
* One key per service: a second key for the same https address is refused. No account rotation.
* Proxies: direct / system / HTTP / SOCKS5 (remote DNS) / built-in Xray, with a policy per provider — see NETWORK.md.

// Non-blocking smoke test of the chat providers that need no key (read from the shipped catalog): model discovery and one
// tiny request. These are free third-party services, so a failure is a warning, never a failed build. No secrets involved.
import { appendFileSync, readFileSync } from 'node:fs';

const catalog = JSON.parse(readFileSync(new URL('../src-tauri/src/ai/remote/providers.json', import.meta.url), 'utf8'));
const rows = [];

async function call(url, init = {}) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'KekenikCode-ci-smoke', 'content-type': 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

for (const p of catalog.providers.filter((x) => x.keyless)) {
  try {
    const list = (await call(`${p.baseUrl}/models`)).data ?? [];
    const free = p.discover?.freeOnly ? list.filter((m) => m.isFree === true || String(m.id).endsWith(':free')) : list;
    const chat = free.filter((m) => !/embed|whisper|tts|guard|image|diffusion|rerank|bge/i.test(m.id));
    if (!chat.length) throw new Error(`no usable model among ${list.length}`);
    let error = 'no model answered';
    let answered = '';
    for (const m of chat.slice(0, 3)) {
      try {
        const out = await call(`${p.baseUrl}/chat/completions`, {
          method: 'POST',
          body: JSON.stringify({ model: m.id, max_tokens: 64, messages: [{ role: 'user', content: 'سلام! فقط یک کلمه جواب بده.' }] }),
        });
        if (!out.choices?.length) throw new Error('no choices');
        answered = m.id;
        break;
      } catch (e) {
        error = `${m.id}: ${e.message}`;
      }
    }
    if (!answered) throw new Error(error);
    rows.push([p.id, 'ok', `${chat.length} models; answered by ${answered}`]);
  } catch (e) {
    rows.push([p.id, 'warning', e.message]);
    console.log(`::warning title=Keyless provider ${p.id}::${String(e.message).replace(/\s+/g, ' ')}`);
  }
}

const table = ['### Keyless providers (informational)', '', '| provider | result | detail |', '|---|---|---|', ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
console.log(table);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);

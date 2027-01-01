import { describe, expect, it } from 'vitest';
import { ctxAt } from '@/features/smartcomplete/__tests__/ghostHarness';
import type { CompletionContext, Suggestion } from '@/features/smartcomplete/ghost/types';
import { ModelSource } from '../ghostSource';
import { LocalProvider } from '../providers/local/provider';
import { LOCAL_DEFAULTS, type LocalSettings } from '../providers/local/settings';
import type { InfillEvent } from '../providers/local/backend';
import { ProviderRegistry } from '../registry';
import { TaskRouter } from '../router';
import { FakeBackend } from './fakes';

/**
 * A damaged or unsuitable model (wrong file, truncated download that still has a valid header, a base model with the wrong prompt format)
 * does not fail loudly — it answers with garbage. Whatever it says must never throw, never stall, and never reach the editor as text that
 * would corrupt the document (control characters, special tokens, hundreds of lines, nothing but whitespace).
 */
const settings = (o: Partial<LocalSettings> = {}): LocalSettings => ({ ...LOCAL_DEFAULTS, enabled: true, model: 'a.gguf', timeoutMs: 2000, debounceMs: 0, maxTokens: 48, multiline: true, relatedCode: true, promptTokens: 3000, ...o });
const METHOD = 'public class A\n{\n    public int Add(int a, int b)\n    {\n        |\n    }\n}\n';
const events = (raw: string, step: number): InfillEvent[] => {
  const out: InfillEvent[] = [];
  for (let i = 0; i < raw.length; i += step) out.push({ requestId: 'r', kind: 'delta', text: raw.slice(i, i + step) });
  out.push({ requestId: 'r', kind: 'done', tokensPredicted: 1, endpoint: '/infill' });
  return out;
};
async function ask(raw: string, step: number, s: LocalSettings, ctx: CompletionContext = ctxAt(METHOD)): Promise<{ out: Suggestion[]; ms: number }> {
  const be = new FakeBackend();
  be.events = events(raw, step);
  const reg = new ProviderRegistry();
  reg.register(new LocalProvider(be, () => s));
  const src = new ModelSource({ router: new TaskRouter(reg), settings: () => s, powerSave: () => false });
  const out: Suggestion[] = [];
  const t0 = performance.now();
  for await (const x of src.provide(ctx, new AbortController().signal)) out.push(x);
  return { out, ms: performance.now() - t0 };
}
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const cases: Record<string, string> = {
  'NUL bytes': 'return a\u0000 + b\u0000;',
  'control characters': 'return a\u0007 + \u001b[31mb\u001b[0m;',
  'special tokens leaking through': '<|fim_prefix|>return a + b;<|fim_suffix|><|file_sep|><|endoftext|>',
  'only whitespace': ' \t \n\n   \r\n  ',
  'only a brace': '}',
  'only closing brackets': ')]};)]};',
  'a runaway repeated word': 'the '.repeat(50_000),
  'a huge single line': 'x'.repeat(400_000),
  'hundreds of lines': 'Use(i);\n'.repeat(5_000),
  'unterminated string': 'var s = "abc',
  'unterminated raw string and comment': 'var s = """abc /* never closed',
  'braces opened and never closed': '{ { { { { { { { { { { {'.repeat(100),
  'lone surrogates': 'return \ud800 + \udfff;',
  'binary-looking text': Array.from({ length: 4000 }, (_, i) => String.fromCharCode((i * 7919) % 65536)).join(''),
  'prose instead of code': 'Sure! Here is the code you asked for:\n```csharp\nreturn a + b;\n```\nLet me know if you need anything else.',
};

describe('a model that answers with garbage', () => {
  for (const [name, raw] of Object.entries(cases)) {
    for (const multiline of [false, true]) {
      it(`${name} (${multiline ? 'multi-line' : 'single-line'}) is dropped or cleaned, never thrown`, async () => {
        const s = settings({ multiline, maxLines: 6 });
        const { out, ms } = await ask(raw, 97, s);
        expect(ms).toBeLessThan(3000);
        expect(out.length).toBeLessThanOrEqual(1);
        for (const x of out) {
          expect(CONTROL.test(x.text), 'control character reached the editor').toBe(false);
          expect(/<\|[a-z_]+\|>/i.test(x.text), 'special token reached the editor').toBe(false);
          expect(x.text.trim().length).toBeGreaterThan(0);
          expect(x.text.split('\n').length).toBeLessThanOrEqual(multiline ? 7 : 1);
          expect(x.text.length).toBeLessThan(20_000);
          expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(x.text), 'lone surrogate reached the editor').toBe(false);
        }
      });
    }
  }

  it('an error event in the middle of a stream is reported to the orchestrator (benching), not swallowed or thrown into the editor', async () => {
    const be = new FakeBackend();
    be.events = [{ requestId: 'r', kind: 'delta', text: 'return a' }, { requestId: 'r', kind: 'error', message: 'model server crashed' }];
    const s = settings();
    const reg = new ProviderRegistry();
    reg.register(new LocalProvider(be, () => s));
    const src = new ModelSource({ router: new TaskRouter(reg), settings: () => s, powerSave: () => false });
    let failed = false;
    try { for await (const x of src.provide(ctxAt(METHOD), new AbortController().signal)) void x; } catch { failed = true; }
    expect(failed).toBe(true);
  });
});

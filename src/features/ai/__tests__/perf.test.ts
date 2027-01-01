import { describe, expect, it } from 'vitest';
import { ctxAt } from '@/features/smartcomplete/__tests__/ghostHarness';
import type { CompletionContext } from '@/features/smartcomplete/ghost/types';
import { stableWindow } from '../fim';
import { ModelSource } from '../ghostSource';
import { PromptBudget, MIN_PROMPT_TOKENS } from '../promptBudget';
import type { InfillEvent } from '../providers/local/backend';
import { LocalProvider } from '../providers/local/provider';
import { LOCAL_DEFAULTS, resolveLocal, type LocalSettings } from '../providers/local/settings';
import { CANCEL_CONFIRM_MS, TauriLocalBackend, type Ipc } from '../providers/local/tauriBackend';
import { ProviderRegistry } from '../registry';
import { TaskRouter } from '../router';
import { FakeBackend } from './fakes';

const settings = (o: Partial<LocalSettings> = {}): LocalSettings => ({ ...LOCAL_DEFAULTS, enabled: true, model: 'a.gguf', debounceMs: 0, ...o });
function make(be: FakeBackend, s: LocalSettings, extra: Partial<ConstructorParameters<typeof ModelSource>[0]> = {}): ModelSource {
  const reg = new ProviderRegistry();
  reg.register(new LocalProvider(be, () => s));
  return new ModelSource({ router: new TaskRouter(reg), settings: () => s, powerSave: () => false, ...extra });
}
const run = async (src: ModelSource, ctx: CompletionContext): Promise<void> => { for await (const x of src.provide(ctx, new AbortController().signal)) void x; };
const prompt = (p: { prefix: string; suffix: string; extra?: { filename: string; text: string }[] }): string =>
  `${(p.extra ?? []).map((e) => e.filename + e.text).join('')}\u0001${p.prefix}\u0002${p.suffix}\u0003` // a FIM marker is one token;
const common = (a: string, b: string): number => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };

const method = (i: number): string => `    public int Method${i}(int value)\n    {\n        return value + ${i};\n    }\n\n`;
const file = (before: number, typed: string, after = 30): string =>
  `public class A\n{\n${Array.from({ length: before }, (_, i) => method(i)).join('')}    public void Run()\n    {\n        ${typed}|\n    }\n\n${Array.from({ length: after }, (_, i) => method(1000 + i)).join('')}}\n`;

async function typing(before: number, s: LocalSettings, extra: Partial<ConstructorParameters<typeof ModelSource>[0]> = {}): Promise<string[]> {
  const be = new FakeBackend();
  const src = make(be, s, extra);
  const line = 'var total = Method1(';
  for (let n = 4; n <= line.length; n++) await run(src, ctxAt(file(before, line.slice(0, n))));
  return be.requests.map((r) => prompt(r.params));
}

describe('prompt cache: consecutive keystrokes share the beginning of the prompt', () => {
  it.each([[4, 'small file'], [12, 'file around the window size'], [200, 'large file']])('%i methods before the caret (%s)', async (before) => {
    const prompts = await typing(before as number, settings());
    expect(prompts.length).toBeGreaterThan(10);
    for (let i = 1; i < prompts.length; i++) expect(common(prompts[i - 1], prompts[i]) / prompts[i].length).toBeGreaterThan(0.8);
  });

  it('related code is chosen once per window and member, so it does not move while typing', async () => {
    let calls = 0;
    const prompts = await typing(40, settings({ relatedCode: true }), { extra: async () => { calls++; return [{ id: `x${calls}`, kind: 'symbol', label: `T${calls}.cs`, text: `class T${calls} {}\n`, priority: 1, trim: false }]; } });
    expect(calls).toBe(1);
    for (let i = 1; i < prompts.length; i++) expect(common(prompts[i - 1], prompts[i]) / prompts[i].length).toBeGreaterThan(0.8);
  });

  it('the window start moves in blocks and starts on a line', () => {
    const text = Array.from({ length: 400 }, (_, i) => `line ${i};\n`).join('');
    const starts = new Set<number>();
    for (let o = 2000; o < 3000; o++) {
      const { prefix } = stableWindow(text, o, 800, 100);
      expect(prefix.length).toBeLessThanOrEqual(800);
      expect(prefix.length).toBeGreaterThan(800 - 200 - 12);
      expect(text[o - prefix.length - 1]).toBe('\n');
      starts.add(o - prefix.length);
    }
    expect(starts.size).toBeLessThanOrEqual(6);
  });
});

describe('weak-PC profile', () => {
  it('is the default', () => {
    expect(resolveLocal({})).toMatchObject({ promptTokens: 512, suffixTokens: 64, relatedCode: false, multiline: false, maxTokens: 24, timeoutMs: 10000 });
  });
  it('never overwrites what the user stored', () => {
    const stored = { 'ai.local.relatedCode': true, 'ai.local.multiline': true, 'ai.local.maxTokens': 96, 'ai.local.timeoutMs': 6000, 'ai.local.context': 8192 };
    expect(resolveLocal(stored)).toMatchObject({ relatedCode: true, multiline: true, maxTokens: 96, timeoutMs: 6000, context: 8192 });
  });
});

describe('automatic prompt size', () => {
  it('shrinks to what can be read in the time limit, with hysteresis', () => {
    const b = new PromptBudget();
    expect(b.tokens(512)).toBe(512);
    b.measured(6, 100, 6000); // too few tokens to say anything
    expect(b.tokens(512)).toBe(512);
    b.measured(640, 9850, 6000); // 65 tokens/s
    expect(b.tokens(512)).toBe(192);
    b.measured(192, 2700, 6000); // 71 tokens/s: not enough of a change to move the window
    expect(b.tokens(512)).toBe(192);
    b.measured(500, 1000, 6000);
    expect(b.tokens(512)).toBe(512);
  });
  it('shrinks after a timeout and stops at the floor', () => {
    const b = new PromptBudget();
    b.timedOut(512);
    expect(b.tokens(512)).toBe(384);
    for (let i = 0; i < 9; i++) b.timedOut(512);
    expect(b.tokens(512)).toBe(MIN_PROMPT_TOKENS);
  });
});

describe('why there is no suggestion', () => {
  const hanging = (): FakeBackend => {
    const be = new FakeBackend();
    be.infill = async function* (_o, params, signal) {
      be.requests.push({ o: _o, params });
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
    };
    return be;
  };
  it.each([[false, 'timeout', 384], [true, 'loading', 512]])('loading=%s → %s', async (loading, note, tokens) => {
    const notes: (string | null)[] = [];
    const src = make(hanging(), settings({ timeoutMs: 500 }), { note: (n) => notes.push(n), isLoading: async () => loading as boolean });
    await run(src, ctxAt(file(2, 'var x = ')));
    await new Promise((r) => setTimeout(r, 10));
    expect(notes[notes.length - 1]).toBe(note);
    expect(src.budget.tokens(512)).toBe(tokens);
  });
  it('the server timing of an answer adjusts the budget and clears the note', async () => {
    const be = new FakeBackend();
    be.events = [{ requestId: 'r', kind: 'delta', text: 'x;', promptTokens: 400, promptMs: 20000 } as InfillEvent, { requestId: 'r', kind: 'done' } as InfillEvent];
    const notes: (string | null)[] = [];
    const src = make(be, settings(), { note: (n) => notes.push(n) });
    await run(src, ctxAt(file(2, 'var x = ')));
    expect(notes).toEqual([null]);
    expect(src.budget.tokens(512)).toBe(192); // 20 tokens/s × 10 s × 0.6
  });
});

describe('one request on the wire', () => {
  function rust() {
    const sent: string[] = [];
    let listener: ((e: unknown) => void) | null = null;
    const ipc: Ipc = {
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        if (cmd === 'ai_infill') sent.push((args!.request as { params: { prefix: string } }).params.prefix);
        if (cmd === 'ai_infill') ids.push((args!.request as { requestId: string }).requestId);
        return undefined as T;
      },
      async listen<T>(_e: string, cb: (p: T) => void): Promise<() => void> { listener = cb as (p: unknown) => void; return () => { listener = null; }; },
    };
    const ids: string[] = [];
    return { ipc, sent, end: (i: number) => listener?.({ requestId: ids[i], kind: 'done' }), listening: () => listener !== null };
  }
  const tick = (): Promise<unknown> => new Promise((r) => setTimeout(r, 5));
  const opts = { modelFile: 'a.gguf', threads: 0, context: 4096, idleMinutes: 10 };
  const start = (be: TauriLocalBackend, prefix: string) => {
    const ac = new AbortController();
    const done = (async () => { for await (const e of be.infill(opts, { prefix, suffix: '' }, ac.signal)) void e; })();
    return { ac, done };
  };

  it('a second request waits; only the newest waiter is sent', async () => {
    const f = rust();
    const be = new TauriLocalBackend(f.ipc);
    const a = start(be, 'a'); await tick();
    const b = start(be, 'b'); await tick();
    expect(f.sent).toEqual(['a']);
    const c = start(be, 'c'); await b.done; // replaced, never sent
    expect(f.sent).toEqual(['a']);
    f.end(0); await a.done; await tick();
    expect(f.sent).toEqual(['a', 'c']);
    f.end(1); await c.done;
    expect(f.listening()).toBe(false);
  });

  it('after an abort the next one is sent only when the server side confirms the end', async () => {
    const f = rust();
    const be = new TauriLocalBackend(f.ipc);
    const a = start(be, 'a'); await tick();
    a.ac.abort(); await a.done; // the editor is not kept waiting
    const b = start(be, 'b'); await tick();
    expect(f.sent).toEqual(['a']);
    f.end(0); await tick();
    expect(f.sent).toEqual(['a', 'b']);
    f.end(1); await b.done;
    expect(CANCEL_CONFIRM_MS).toBeGreaterThan(0);
  });
});

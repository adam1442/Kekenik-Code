import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGhostProvider } from '../ghost/monaco';
import { setGhostVisible } from '../ghost/state';
import type { Suggestion } from '../ghost/types';

/**
 * The Monaco adapter against a tiny fake of the parts it touches: after an accept it listens to the model for 10 s (to notice a
 * correction); that listener must be gone afterwards in every case, and `dispose()` must release everything.
 */
function fakeMonaco(sampleText: string, withEditor: boolean, maxColumn = 9) {
  const contentListeners = new Set<(e: unknown) => void>();
  const model = {
    getLanguageId: () => 'csharp',
    getLineContent: () => 'var x = ',
    getLineMaxColumn: () => maxColumn,
    onDidChangeContent(cb: (e: unknown) => void) { contentListeners.add(cb); return { dispose: () => { contentListeners.delete(cb); } }; },
    getOffsetAt: () => sampleText.length,
    getPositionAt: () => ({ lineNumber: 1, column: 1 }),
    getValueInRange: () => sampleText,
  };
  const editor = {
    getModel: () => model,
    hasTextFocus: () => true,
    getSelection: () => ({ isEmpty: () => true }),
    getSelections: () => [{}],
    getOption: () => false,
    getContribution: () => null,
    getPosition: () => ({ lineNumber: 1, column: sampleText.length + 1 }),
  };
  let provider: Record<string, (...a: unknown[]) => unknown> | null = null;
  let registered = 0;
  let unregistered = 0;
  const monaco = {
    Range: class { constructor(public a: number, public b: number, public c: number, public d: number) {} },
    editor: { getEditors: () => (withEditor ? [editor] : []), EditorOption: { readOnly: 1 } },
    languages: {
      InlineCompletionTriggerKind: { Explicit: 1, Automatic: 0 },
      InlineCompletionEndOfLifeReasonKind: { Accepted: 0, Rejected: 1, Ignored: 2 },
      registerInlineCompletionsProvider(_lang: string, p: unknown) { provider = p as typeof provider; registered++; return { dispose: () => { unregistered++; } }; },
    },
  };
  return { monaco, model, listeners: contentListeners, get provider() { return provider!; }, get registered() { return registered; }, get unregistered() { return unregistered; } };
}

async function acceptOne(withEditor: boolean) {
  const sample = 'foo.Bar()';
  const f = fakeMonaco(sample, withEditor);
  const sug: Suggestion = { text: sample, sourceId: 't', pattern: 'p', confidence: 0.9 } as Suggestion;
  const calls: string[] = [];
  const orchestrator = {
    disposed: false,
    settle: async () => true,
    suggest: async () => [sug],
    shown: () => calls.push('shown'),
    accepted: () => calls.push('accepted'),
    rejected: () => calls.push('rejected'),
    editedAfterAccept: () => calls.push('edited'),
  };
  const ctx = { partial: '', indent: '', lineBefore: 'var x = ', lineAfter: '' };
  const reg = registerGhostProvider(f.monaco as never, { orchestrator: orchestrator as never, buildContext: () => ctx as never });
  const res = (await f.provider.provideInlineCompletions(f.model, { lineNumber: 1, column: 9 }, { triggerKind: 0 }, { onCancellationRequested: () => ({ dispose() {} }) })) as { items: object[] };
  expect(res.items).toHaveLength(1);
  const item = res.items[0];
  f.provider.handleItemDidShow({}, item);
  f.provider.handleEndOfLifetime({}, item, { kind: 0 });
  return { f, reg, calls };
}

describe('ghost text Monaco adapter', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); setGhostVisible(false); });

  it.each([true, false])('the model listener opened by an accept is released after the window (editor present: %s)', async (withEditor) => {
    const { f, reg, calls } = await acceptOne(withEditor);
    expect(calls).toContain('accepted');
    expect(f.listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(f.listeners.size).toBe(0);
    reg.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('dispose() releases the listener, the timer and the provider at once', async () => {
    const { f, reg } = await acceptOne(true);
    expect(f.listeners.size).toBe(1);
    reg.dispose();
    expect(f.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(f.registered).toBe(1);
    expect(f.unregistered).toBe(1);
  });

  it('a second accept replaces the first listener instead of stacking another one', async () => {
    const { f, reg } = await acceptOne(true);
    const res = (await f.provider.provideInlineCompletions(f.model, { lineNumber: 1, column: 9 }, { triggerKind: 0 }, { onCancellationRequested: () => ({ dispose() {} }) })) as { items: object[] };
    f.provider.handleEndOfLifetime({}, res.items[0], { kind: 0 });
    expect(f.listeners.size).toBe(1);
    reg.dispose();
    expect(f.listeners.size).toBe(0);
  });

  it('a very long line (data, not typing) is answered with nothing and nothing is analysed', async () => {
    const f = fakeMonaco('x', true, 150_000);
    let built = 0;
    const orchestrator = { disposed: false, settle: async () => true, suggest: async () => [], shown: () => undefined, accepted: () => undefined, rejected: () => undefined, editedAfterAccept: () => undefined };
    const reg = registerGhostProvider(f.monaco as never, { orchestrator: orchestrator as never, buildContext: () => { built++; return null; } });
    const res = (await f.provider.provideInlineCompletions(f.model, { lineNumber: 1, column: 9 }, { triggerKind: 0 }, { onCancellationRequested: () => ({ dispose() {} }) })) as { items: object[] };
    expect(res.items).toHaveLength(0);
    expect(built).toBe(0);
    reg.dispose();
  });
});

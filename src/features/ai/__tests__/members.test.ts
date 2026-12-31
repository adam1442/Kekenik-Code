import { afterEach, describe, expect, it } from 'vitest';
import { ctxAt } from '@/features/smartcomplete/__tests__/ghostHarness';
import { smartRankHook } from '@/features/smartcomplete/hook';
import { RoslynMembers } from '../sources/members';
import { getAi, startAi, stopAi } from '../runtime';
import { setAiExtraSources } from '../hook';
import { FakeBackend } from './fakes';

const body = (typed: string): string => `public class A\n{\n    void Run(System.Collections.Generic.List<int> items)\n    {\n        items.${typed}|\n    }\n}\n`;
const SRC = body('Ad');
const LINE = '        items.';
const at = (labels: string[], now = 0) => {
  const m = new RoslynMembers(() => now);
  m.record({ line: 5, lineText: LINE, column: LINE.length + 1, labels });
  return m;
};

describe('RoslynMembers (what Roslyn listed after `x.`)', () => {
  it('answers for the same line and the same text before the member name; labels lose their display suffix', () => {
    const m = at(['Add', 'AddRange', 'Insert<T>', 'Count']);
    const ctx = ctxAt(SRC);
    expect([...(m.at(ctx) ?? [])].sort()).toEqual(['Add', 'AddRange', 'Count', 'Insert']);
  });
  it('says "unknown" (null) for another line, another receiver, a stale list, or a list that was not a member list', () => {
    const ctx = ctxAt(SRC);
    expect(at(['Add']).at({ ...ctx, line: ctx.line + 1 })).toBeNull();
    expect(at(['Add']).at({ ...ctx, lineBefore: '        other.Ad' })).toBeNull();
    let now = 0;
    const m = new RoslynMembers(() => now);
    m.record({ line: 5, lineText: LINE, column: LINE.length + 1, labels: ['Add'] });
    now = 61_000;
    expect(m.at(ctx)).toBeNull();
    const plain = new RoslynMembers(() => 0);
    plain.record({ line: 5, lineText: '        ite', column: 12, labels: ['items'] });
    expect(plain.at(ctx)).toBeNull();
    m.clear();
    expect(m.at(ctx)).toBeNull();
  });
  it('a list requested in the middle of the member name still describes the receiver', () => {
    const m = new RoslynMembers(() => 0);
    m.record({ line: 5, lineText: LINE + 'Ad', column: LINE.length + 3, labels: ['Add'] });
    expect(m.at(ctxAt(SRC))?.has('Add')).toBe(true);
  });
});

describe('wired through the completion hook while a model is in use', () => {
  afterEach(async () => { await stopAi(); setAiExtraSources([]); });

  it('a made-up member is dropped, a real one is kept; after stopAi nothing is recorded or rejected', async () => {
    const rt = startAi(new FakeBackend());
    const model = { id: 'm', getVersionId: () => 1, getLineContent: () => LINE };
    smartRankHook(model, { lineNumber: 5, column: LINE.length + 1 }, [{ label: 'Add' }, { label: { label: 'Count' } }]);
    const ctx = { ...ctxAt(body('')), docId: 'm' };
    expect(rt.modelSource.finish('Ad(item);', ctx, '', 6, true)).toBe('');
    // the same line of ANOTHER document is not judged by this list (SC-21)
    expect(rt.modelSource.finish('Ad(item);', { ...ctx, docId: 'other' }, '', 6, true)).toBe('Ad(item);');
    expect(rt.modelSource.finish('Add(item);', ctx, '', 6, true)).toBe('Add(item);');
    // the user already typed `Ad`: the model continues with `d(item);`, the member checked is `Add` / `Adx`
    const typed = { ...ctxAt(SRC), docId: 'm' };
    expect(rt.modelSource.finish('d(item);', typed, '', 6, true)).toBe('d(item);');
    expect(rt.modelSource.finish('x(item);', typed, '', 6, true)).toBe('');
    await stopAi();
    expect(getAi()).toBeNull();
    smartRankHook(model, { lineNumber: 5, column: LINE.length + 1 }, [{ label: 'Add' }]);
    const rt2 = startAi(new FakeBackend());
    expect(rt2.modelSource.finish('Ad(item);', ctx, '', 6, true)).toBe('Ad(item);'); // nothing known ⇒ never rejects on a guess
  });
});

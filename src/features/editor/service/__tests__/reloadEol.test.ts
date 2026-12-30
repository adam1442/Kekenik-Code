// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { disposeDoc, getDocState, listDocs, openDoc, reloadDoc } from '../documents';
import { saveDoc } from '../saveService';
import { h, type FakeModel } from './fakes';

const P = '/w/a.cs';

afterEach(() => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  h.reset();
});

describe('Reload follows the line endings on disk (M-05)', () => {
  it.each([
    ['CRLF', 'LF', 'a\r\nb\r\n', 'a\nb\n'],
    ['LF', 'CRLF', 'a\nb\n', 'a\r\nb\r\n'],
  ])('%s file converted to %s outside stays converted after the next save', async (_from, to, before, after) => {
    h.external(P, before);
    const model = (await openDoc(P)).model as unknown as FakeModel;
    h.external(P, after);
    await reloadDoc(P);
    expect(getDocState(P)).toMatchObject({ eol: to, dirty: false });
    model.pushEditOperations([], [{ range: { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 2 }, text: 'x' }]);
    await saveDoc(P);
    expect(h.text(P)).toBe(after.replace('a', 'ax'));
  });
});

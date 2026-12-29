// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { setEditorSetting } from '../../editorSettings';
import { disposeDoc, getDocState, listDocs, openDoc } from '../documents';
import { installAutosave, registerFormatter, saveDoc, saveEvents } from '../saveService';
import { h, tick, type FakeModel } from './fakes';

const P = '/w/a.cs';
const TYPED = 'void M()  \n{\n    Run();\n    \n}'; // Enter after `Run();`: the caret sits on an indented blank line
const formatter = vi.fn();
let uninstall: () => void;
let off: { dispose(): void };

const typeInBlock = async (caretLine: number): Promise<FakeModel> => {
  h.external(P, 'x');
  const model = (await openDoc(P)).model as unknown as FakeModel;
  h.cursors.push({ model, lines: [caretLine] });
  model.setValue(TYPED);
  return model;
};
const pause = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(3000);
  await tick();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  setEditorSetting('autosave', 'afterDelay');
  setEditorSetting('trimWhitespace', true);
  setEditorSetting('finalNewline', true);
  setEditorSetting('formatOnSave', true);
  off = registerFormatter(formatter);
  uninstall = installAutosave();
});
afterEach(() => {
  uninstall();
  off.dispose();
  formatter.mockClear();
  for (const d of [...listDocs()]) disposeDoc(d.path);
  h.reset();
  vi.useRealTimers();
});

describe('delayed autosave does not reformat under the caret (M-11)', () => {
  it('keeps the indentation of the caret line, trims the others and runs no formatter', async () => {
    const autos: unknown[] = [];
    const sub = saveEvents.afterSave.event((e) => autos.push(e.auto));
    const model = await typeInBlock(4);
    await pause();
    sub();
    expect(model.getLineContent(4)).toBe('    ');
    expect(h.text(P)).toBe('void M()\n{\n    Run();\n    \n}\n');
    expect(formatter).not.toHaveBeenCalled();
    expect(autos).toEqual([true]);
    expect(getDocState(P)?.dirty).toBe(false);
  });

  it('adds no final newline while the caret is on the last line', async () => {
    await typeInBlock(5);
    await pause();
    expect(h.text(P).endsWith('}')).toBe(true);
  });

  it('a manual save still formats and trims every line', async () => {
    const model = await typeInBlock(4);
    await saveDoc(P);
    expect(model.getLineContent(4)).toBe('');
    expect(formatter).toHaveBeenCalledOnce();
  });
});

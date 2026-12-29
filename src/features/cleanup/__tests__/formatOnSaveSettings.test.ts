// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('../../editor/service/__tests__/fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('@/features/editor/monaco/loader', async () => { const { h } = await import('../../editor/service/__tests__/fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('@/features/editor/monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));
const lsp = vi.hoisted(() => ({ format: vi.fn(async () => {}), usings: vi.fn(async () => {}), dotnet: vi.fn(async () => ({ code: 0 })) }));
vi.mock('../lspFormat', () => ({ lspFormatReady: () => true, lspFormatDoc: lsp.format, lspOrganizeUsings: lsp.usings }));
vi.mock('../scope', () => ({ planScope: async () => ({ target: '/w/a.csproj', cwd: '/w' }) }));
vi.mock('../dotnetFormat', () => ({ dotnetFormatAvailable: async () => ({ ok: true }), runDotnetFormat: lsp.dotnet }));

import { disposeDoc, listDocs, openDoc } from '@/features/editor/service/documents';
import { saveDoc } from '@/features/editor/service/saveService';
import { importSettings } from '@/features/settings/api';
import { installX3Providers } from '@/features/xaml/x3/monaco/providers';
import { X3_DEFINITIONS } from '@/features/xaml/x3/settings';
import { registerSettings } from '@/features/settings/registry';
import { migrateSettings, useSettings } from '@/state/settings.store';
import { h, type FakeModel } from '../../editor/service/__tests__/fakes';
import { installFormatOnSave } from '../formatOnSave';
import { registerCleanupSettings } from '../profiles';

const CS = '/w/a.cs';
const XAML = '/w/a.xaml';
const MESSY = '<Grid><Button   Content="سلام"></Button></Grid>';
const disposable = () => ({ dispose() {} });

beforeAll(() => {
  registerCleanupSettings();
  registerSettings(X3_DEFINITIONS);
  installFormatOnSave();
  const monaco = { ...h.monaco, languages: { registerDocumentFormattingEditProvider: disposable, registerDocumentRangeFormattingEditProvider: disposable, registerCodeActionProvider: disposable, registerCompletionItemProvider: disposable } };
  installX3Providers({ monaco, featuresOn: () => true } as never);
});
beforeEach(() => useSettings.getState().replaceLayer('app', {}));
afterEach(() => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  h.reset();
  vi.clearAllMocks();
  vi.useRealTimers();
});

/** Opens `path`, saves it and reports what each formatter did. */
async function save(path: string, text: string): Promise<{ lsp: number; usings: number; xaml: boolean }> {
  lsp.format.mockClear();
  lsp.usings.mockClear();
  h.external(path, text);
  const model = (await openDoc(path)).model as unknown as FakeModel;
  model.getLanguageId = () => (path.endsWith('.xaml') ? 'xaml' : 'csharp');
  expect(await saveDoc(path)).toBe(true);
  return { lsp: lsp.format.mock.calls.length, usings: lsp.usings.mock.calls.length, xaml: h.text(path) !== text };
}
const set = (key: string, value: unknown): void => useSettings.getState().setValue(key, value);

describe('each format-on-save setting works on its own (H-03)', () => {
  it('nothing is formatted with the defaults', async () => {
    expect(await save(CS, 'class A { }')).toEqual({ lsp: 0, usings: 0, xaml: false });
    expect(await save(XAML, MESSY)).toEqual({ lsp: 0, usings: 0, xaml: false });
  });

  it('only "Format XAML on save"', async () => {
    set('xaml.format.onSave', true);
    expect((await save(XAML, MESSY)).xaml).toBe(true);
    expect((await save(CS, 'class A { }')).lsp).toBe(0);
  });

  it.each([['lsp', 0], ['lsp+usings', 1]])('only format.onSave = %s', async (mode, usings) => {
    set('format.onSave', mode);
    expect(await save(CS, 'class A { }')).toEqual({ lsp: 1, usings, xaml: false });
    expect(await save(XAML, MESSY)).toEqual({ lsp: 0, usings: 0, xaml: false });
  });

  it('only format.onSave = dotnetFormatWhitespace runs after the save, for C# only', async () => {
    set('format.onSave', 'dotnetFormatWhitespace');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await save(XAML, MESSY);
    await save(CS, 'class A { }');
    await vi.advanceTimersByTimeAsync(2500);
    await vi.waitFor(() => expect(lsp.dotnet).toHaveBeenCalledOnce());
  });

  it('a stored editor.formatOnSave becomes format.onSave and formats C#', async () => {
    useSettings.getState().replaceLayer('app', migrateSettings({ schemaVersion: 2, values: { 'editor.formatOnSave': true } }));
    expect((await save(CS, 'class A { }')).lsp).toBe(1);
  });

  it('migration keeps an explicit format.onSave and drops the old key', () => {
    const run = (values: Record<string, unknown>) => migrateSettings({ schemaVersion: 2, values });
    expect(run({ 'editor.formatOnSave': true, 'format.onSave': 'lsp+usings' })).toEqual({ 'format.onSave': 'lsp+usings' });
    expect(run({ 'editor.formatOnSave': false })).toEqual({ 'format.onSave': 'off' });
    expect(run({})).toEqual({});
  });

  it('importing an old settings file migrates the old key too', () => {
    const r = importSettings(JSON.stringify({ kind: 'kekenik-settings', schemaVersion: 2, values: { 'editor.formatOnSave': true } }));
    expect(r.skipped).toEqual([]);
    expect(useSettings.getState().values['format.onSave']).toBe('lsp');
  });
});

import { describe, expect, it } from 'vitest';
import { collect, type RefHost } from '../resolve';
import { parseAiIgnore } from '../../security/secrets';

const files: Record<string, string> = {
  'App/Views/MainView.xaml': '<Window/>',
  'App/ViewModels/MainViewModel.cs': 'class MainViewModel { string password = "hunter22"; }',
  'پوشه من/کلاس نمونه.cs': Array.from({ length: 50 }, (_, i) => `line${i + 1}`).join('\n'),
  '.env': 'TOKEN=abcdefgh',
  'private/Hidden.cs': 'hidden',
};
const host: RefHost = {
  root: () => 'C:/work',
  active: () => ({ path: 'App/Views/MainView.xaml', text: '<Window unsaved="1"/>' }),
  read: async (p) => files[p] ?? null,
  files: async () => Object.keys(files),
  problems: () => [{ path: 'C:/work/App/ViewModels/MainViewModel.cs', line: 1, column: 7, severity: 'error', code: 'CS1', message: 'boom' }],
  gitDiff: async () => 'diff --git a/.env b/.env\n+TOKEN=zzzzzzzz\ndiff --git a/App/x.cs b/App/x.cs\n+ok\n',
  terminal: () => 'dotnet build\nfailed',
  symbols: async () => [{ name: 'MainViewModel', path: 'C:/work/App/ViewModels/MainViewModel.cs', line: 1 }],
  projects: () => [],
  aiIgnore: async () => parseAiIgnore('private/'),
};
const run = (text: string, includeActive = false) => collect(host, text, { includeActive, picked: [] });

describe('resolving references', () => {
  it('reads a Persian path with spaces and a range', async () => {
    const r = await run('#file:"پوشه من/کلاس نمونه.cs":3-4');
    expect(r.attachments.map((a) => [a.label, a.text])).toEqual([['پوشه من/کلاس نمونه.cs:3-4', 'line3\nline4']]);
  });
  it('refuses secrets, ignored files and paths outside the workspace', async () => {
    const r = await run('#file:.env #file:Hidden.cs #file:../x.cs #file:D:/other/a.cs #folder:private');
    expect(r.attachments).toEqual([]);
    expect(r.notes).toHaveLength(5);
  });
  it('filters the diff, redacts, and fills errors, symbols and terminal', async () => {
    const r = await run('#git-diff #errors #symbol:MainViewModel #terminal');
    const all = r.attachments.map((a) => a.text).join('\n');
    expect(all).toContain('App/x.cs');
    expect(all).toContain('CS1 App/ViewModels/MainViewModel.cs:1:7 boom');
    expect(all).toContain('failed');
    expect(all).not.toContain('zzzzzzzz');
    expect(all).not.toContain('hunter22');
  });
  it('adds the active file (unsaved text) and its view model, only while the chip is on', async () => {
    const r = await run('why is the binding empty?', true);
    expect(r.attachments.map((a) => [a.label, a.auto])).toEqual([['App/Views/MainView.xaml', true], ['App/ViewModels/MainViewModel.cs', true]]);
    expect(r.attachments[0]!.text).toContain('unsaved');
    expect((await run('hello')).attachments).toEqual([]);
  });
});

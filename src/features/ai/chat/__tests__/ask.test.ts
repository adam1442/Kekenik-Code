// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', () => ({ platformReady: new Promise(() => undefined), platform: () => ({}) }));

import type { RefHost } from '../../refs/resolve';
import { parseAiIgnore } from '../../security/secrets';
import { fenceBlock, planRequest } from '../../project/budget';
import { askAttachments, stackFrame, writesPersian } from '../askRun';
import { markerRequest } from '../codeActions';

const files: Record<string, string> = {
  'My App/Views/MainView.xaml': '<Window DataContext="x"/>',
  'My App/ViewModels/MainViewModel.cs': 'class MainViewModel {}',
  'private/A.cs': 'hidden',
};
const host = {
  read: async (p: string) => files[p] ?? null,
  files: async () => Object.keys(files),
  aiIgnore: async () => parseAiIgnore('private/'),
} as unknown as RefHost;

describe('asking from the IDE', () => {
  it('attaches the details, the lines and the view model of a XAML problem', async () => {
    const r = await askAttachments(host, { mode: 'fix', details: 'binding failed', label: 'Binding Name', path: 'C:/w/My App/Views/MainView.xaml', line: 1 }, 'C:/w');
    expect(r.attachments.map((a) => a.label)).toEqual(['Binding Name', 'My App/Views/MainView.xaml:1-1', 'My App/ViewModels/MainViewModel.cs']);
  });
  it('keeps back ignored and secret files, also for a selection', async () => {
    for (const path of ['private/A.cs', '.env']) {
      const r = await askAttachments(host, { mode: 'add', path, code: 'TOKEN', line: 1 }, 'C:/w');
      expect(r.attachments).toEqual([]);
      expect(r.notes).toHaveLength(1);
    }
  });
  it('finds the source frame of an exception, spaces included', () => {
    expect(stackFrame('at System.X()\n   at App.Vm.Load() in C:\\My Projects\\App\\Vm.cs:line 12')).toEqual({ path: 'C:\\My Projects\\App\\Vm.cs', line: 12 });
  });
  it('describes diagnostics and follows the language of the chat', () => {
    expect(markerRequest('fix', [{ code: 'CS0103', message: 'no x', startLineNumber: 4, endLineNumber: 4 }], 'a.cs')).toMatchObject({ label: 'CS0103', line: 4, details: 'CS0103 no x (line 4)' });
    expect(writesPersian([{ id: '1', role: 'user', content: 'چرا خطا می‌دهد؟', at: 0 }])).toBe(true);
    expect(writesPersian([])).toBe(false);
  });
  it('does not send the same file twice and drops old files before old messages', () => {
    const a = { id: 'a', kind: 'file' as const, label: 'A.cs', text: 'x'.repeat(3000) };
    const old = { id: 'o', kind: 'file' as const, label: 'Old.cs', text: 'y'.repeat(20_000) };
    const plan = planRequest({
      system: 'S', budget: 2000,
      history: [{ id: '1', role: 'user', content: 'first', at: 0, attachments: [old] }, { id: '2', role: 'user', content: 'second', at: 0, attachments: [a] }, { id: '3', role: 'user', content: 'third', at: 0, attachments: [a] }],
    });
    const all = plan.messages.map((m) => m.content).join('\n');
    expect(all.split(fenceBlock(a))).toHaveLength(2);
    expect(all).toContain('(Attached `Old.cs` earlier.)');
    expect(all).toContain('first');
  });
});

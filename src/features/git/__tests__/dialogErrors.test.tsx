// @vitest-environment jsdom
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitError } from '../types';

const h = vi.hoisted(() => ({
  service: { diffFiles: vi.fn(), readFile: vi.fn() },
  sides: vi.fn(),
}));

vi.mock('../controller', () => ({ getService: () => h.service, currentRoot: () => '/w' }));
vi.mock('../diffSources', () => ({ sidesForRevisions: h.sides }));
vi.mock('../ops', () => ({ runOp: vi.fn() }));
vi.mock('../ui/MiniEditor', () => ({ MiniEditor: ({ value }: { value: string }) => createElement('pre', null, value) }));
vi.mock('@/features/editor/ui/DiffView', () => ({ DiffView: () => createElement('div', { 'data-testid': 'diff' }) }));
vi.mock('@/app/services', () => {
  const p = { fs: { readBytes: async () => new TextEncoder().encode('working') } };
  return { platform: () => p, platformReady: Promise.resolve(p) };
});

import { DialogHost } from '@/features/project/dialogs';
import { showCompareDialog } from '../dialogs/CompareDialog';
import { showMergeDialog } from '../dialogs/MergeDialog';
import { ChangedFilesView } from '../ui/ChangedFilesView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;
const flush = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function mount(el: ReactElement): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(el));
  await flush();
}
const button = (label: string): HTMLButtonElement | undefined => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label);
async function click(label: string): Promise<void> {
  const b = button(label);
  expect(b, `button ${label}`).toBeTruthy();
  await act(async () => b!.click());
  await flush();
}
const alertText = (): string => document.querySelector('[role="alert"]')?.textContent ?? '';
const gitFail = (): GitError => new GitError('git failed', "fatal: bad revision 'nope'\n", 128);

beforeEach(() => {
  h.service.diffFiles.mockReset();
  h.service.readFile.mockReset();
  h.sides.mockReset();
});
afterEach(async () => {
  await click('Close').catch(() => undefined);
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('git dialogs report errors with Retry (N-03)', () => {
  it('Compare: a failing diffFiles is not shown as "No changed files"', async () => {
    h.service.diffFiles.mockRejectedValueOnce(gitFail()).mockResolvedValue([]);
    await mount(createElement(DialogHost));
    await act(async () => showCompareDialog('/w', 'nope', null, 'Compare'));
    await flush();
    expect(alertText()).toContain("fatal: bad revision 'nope'");
    expect(document.body.textContent).not.toContain('No changed files');
    await click('Retry');
    expect(alertText()).toBe('');
    expect(document.body.textContent).toContain('No changed files');
  });

  it('Changed files: a failing diff load is shown, and Retry loads it', async () => {
    const side = { label: 'x', text: '', path: 'a.cs' };
    h.sides.mockRejectedValueOnce(gitFail()).mockResolvedValue({ left: side, right: side });
    await mount(createElement(ChangedFilesView, { root: '/w', a: 'a', b: 'b', files: [{ path: 'a.cs', status: 'M', added: 1, deleted: 1, binary: false }] as never }));
    expect(alertText()).toContain("fatal: bad revision 'nope'");
    expect(document.body.textContent).not.toContain('Select a file to see its diff');
    await click('Retry');
    expect(alertText()).toBe('');
    expect(document.querySelector('[data-testid="diff"]')).not.toBeNull();
  });

  it('Merge: a failing read does not stay on "Loading…"', async () => {
    h.service.readFile.mockRejectedValueOnce(gitFail()).mockRejectedValueOnce(gitFail()).mockResolvedValue(new TextEncoder().encode('side'));
    await mount(createElement(DialogHost));
    await act(async () => void showMergeDialog('a.cs'));
    await flush();
    expect(alertText()).toContain("fatal: bad revision 'nope'");
    expect(document.body.textContent).not.toContain('Loading…');
    expect(button('Apply and Mark Resolved')?.disabled).toBe(true);
    await click('Retry');
    expect(alertText()).toBe('');
    expect(document.body.textContent).toContain('working');
    await click('Cancel');
  });
});

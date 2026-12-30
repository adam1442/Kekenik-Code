// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', () => ({ platformReady: Promise.resolve({ dialog: { pickFile: async () => 'C:/Downloads/my-model.gguf' } }) }));

import { registerSettings } from '@/features/settings/registry';
import { useSettings } from '@/state/settings.store';
import { LocalModelPanel } from '../providers/local/ModelPanel';
import type { AiProgress, Catalog, CatalogModel } from '../providers/local/backend';
import { LOCAL_DEFS } from '../providers/local/settings';
import { setPanelBackend, usePanel } from '../providers/local/store';
import { FakeBackend } from './fakes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
registerSettings(LOCAL_DEFS);

const model = (id: string, o: Partial<CatalogModel> = {}): CatalogModel => ({ id, label: id.toUpperCase(), family: id.split('-')[0], quant: 'Q4', file: `${id}.gguf`, size: 900 * 1024 * 1024, license: 'Apache-2.0', licenseUrl: 'https://license/x', enabled: true, recommended: false, defaultContext: 4096, fim: { mode: 'infill', verified: 'x' }, ...o });
const CATALOG: Catalog = { schema: 1, engine: { tag: 'b1', license: 'MIT', licenseUrl: 'https://mit', asset: { size: 27_823_113 } }, models: [model('qwen2.5-coder-0.5b-q8_0'), model('refact-1.6b-fim-q4_k_m', { family: 'refact' })] };
const file = (f: string, id: string | null, size = 900 * 1024 * 1024) => ({ file: f, path: `D:/data/models/${f}`, size, catalogId: id, verified: id !== null, imported: false });

let root: Root | null = null;
let host: HTMLElement;
const flush = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
async function mount(be: FakeBackend, settings: Record<string, unknown> = {}): Promise<void> {
  be.catalogData = CATALOG;
  setPanelBackend(be);
  useSettings.setState({ values: settings, appValues: { ...settings } }); // `values` is rebuilt from `appValues` on every change, as in the app
  usePanel.setState({ status: null, catalog: null, local: [], progress: {}, server: null, error: null, testing: false, report: null, steps: [], speeds: {}, rss: null, busy: false });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(LocalModelPanel)); });
  await flush();
}
const text = (): string => host.textContent ?? '';
const button = (label: string | RegExp, within: ParentNode = host): HTMLButtonElement => {
  const b = [...within.querySelectorAll('button')].find((x) => (typeof label === 'string' ? x.textContent?.trim() === label : label.test(x.textContent ?? '')));
  if (!b) throw new Error(`no button ${String(label)} in: ${text().slice(0, 400)}`);
  return b;
};
const click = async (b: HTMLElement): Promise<void> => { await act(async () => { b.click(); }); await flush(); };
const rows = (): string[] => [...host.querySelectorAll('tbody tr')].map((r) => r.textContent ?? '');

beforeEach(() => { vi.useRealTimers(); });
afterEach(async () => { await act(async () => { root?.unmount(); }); root = null; host.remove(); setPanelBackend(null); });

describe('Local Model page', () => {
  it('not portable: shows the reason and offers no download, start or test', async () => {
    const be = new FakeBackend();
    be.statusOverride = { allowed: false, reason: 'Local AI is disabled because the application folder is not writable.' };
    await mount(be);
    expect(text()).toContain('not writable');
    expect(host.querySelectorAll('button')).toHaveLength(0);
    expect(be.calls).toEqual([]);
  });

  it('engine missing: asks first (size + licence) and downloads only after the confirmation', async () => {
    const be = new FakeBackend();
    be.statusOverride = { engine: { installed: false, tag: 'b1', dir: null, missing: ['llama-server.exe'], sizeBytes: 27_823_113 } };
    await mount(be);
    expect(text()).toContain('Engine not installed');
    await click(button('Install engine'));
    expect(text()).toContain('27 MB');
    expect(text()).toContain('MIT');
    expect(be.calls).toEqual([]);
    await click(button('Download'));
    expect(be.calls).toEqual(['engine']);
  });

  it('model download: confirmation with size and licence, then progress with percent, speed, cancel; partial files can be resumed', async () => {
    const be = new FakeBackend();
    be.statusOverride = { models: [{ id: 'qwen2.5-coder-0.5b-q8_0', state: 'partial', bytes: 100 * 1024 * 1024, path: null }, { id: 'refact-1.6b-fim-q4_k_m', state: 'not-downloaded', bytes: 0, path: null }] };
    await mount(be);
    expect(button('Resume')).toBeTruthy();
    await click(button('Download'));
    expect(text()).toContain('Apache-2.0');
    expect(text()).toContain('900 MB');
    expect(be.calls).toEqual([]);
    await click(button(/^Download$/, host.querySelector('.st-note[style*="border-left"]') ?? host));
    expect(be.calls).toEqual(['download:refact-1.6b-fim-q4_k_m']);
    const now = vi.spyOn(Date, 'now');
    const p = (received: number): AiProgress => ({ target: 'model:refact-1.6b-fim-q4_k_m', state: 'downloading', receivedBytes: received, totalBytes: 900 * 1024 * 1024, message: '', error: null });
    now.mockReturnValue(1_000); await act(async () => { be.emitDownload(p(0)); });
    now.mockReturnValue(2_000); await act(async () => { be.emitDownload(p(90 * 1024 * 1024)); });
    now.mockRestore();
    expect(text()).toContain('10%');
    expect(text()).toMatch(/90 MB\/s/);
    expect(text()).toContain('left');
    await click(button('Cancel'));
    expect(be.calls).toContain('cancel:model:refact-1.6b-fim-q4_k_m');
  });

  it('estimates are labelled; custom .gguf files are marked Custom and need an FIM format', async () => {
    const be = new FakeBackend();
    be.local = [file('qwen2.5-coder-0.5b-q8_0.gguf', 'qwen2.5-coder-0.5b-q8_0'), file('my-model.gguf', null, 1500 * 1024 * 1024)];
    be.statusOverride = { models: [{ id: 'qwen2.5-coder-0.5b-q8_0', state: 'ready', bytes: 1, path: 'p' }, { id: 'refact-1.6b-fim-q4_k_m', state: 'unverified', bytes: 1, path: 'p' }] };
    await mount(be);
    const r = rows();
    expect(r[0]).toContain('estimate');
    expect(r[0]).toContain('Installed, verified');
    expect(r[1]).toContain('Present, not verified');
    expect(button('Verify')).toBeTruthy();
    expect(r[2]).toContain('Custom');
    expect(r[2]).toContain('Fill-in-the-middle format');
    await click(button('Verify'));
    expect(be.calls).toEqual(['verify:refact-1.6b-fim-q4_k_m']);
  });

  it('running: shows the model, the memory of the process and a Stop button; the page itself never starts anything', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'qwen2.5-coder-0.5b-q8_0.gguf';
    be.local = [file('qwen2.5-coder-0.5b-q8_0.gguf', 'qwen2.5-coder-0.5b-q8_0')];
    await mount(be, { 'ai.local.model': 'qwen2.5-coder-0.5b-q8_0.gguf', 'ai.local.enabled': true });
    expect(host.querySelector('[data-testid=overall]')?.textContent).toBe('Running');
    expect(host.querySelector('[data-testid=rss]')?.textContent).toContain('300 MB');
    await click(button('Stop'));
    expect(be.stops).toBe(1);
    expect(be.calls).toEqual(['stop']);
  });

  it('error: the failure and the log path are shown', async () => {
    const be = new FakeBackend();
    be.statusOverride = { server: { state: 'failed', modelFile: 'a.gguf', restarts: 3, message: null, error: 'The model engine cannot run on this system.', errorKind: 'cpu-unsupported', logPath: 'D:/data/logs/llama-server.log' } };
    await mount(be);
    expect(host.querySelector('[data-testid=overall]')?.textContent).toBe('Error');
    expect(text()).toContain('cannot run on this system');
    expect(text()).toContain('llama-server.log');
  });

  it('Use switches the model: old one stopped completely, new one started (feature on) — and only stopped when the feature is off', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'qwen2.5-coder-0.5b-q8_0.gguf';
    be.local = [file('qwen2.5-coder-0.5b-q8_0.gguf', 'qwen2.5-coder-0.5b-q8_0'), file('refact-1.6b-fim-q4_k_m.gguf', 'refact-1.6b-fim-q4_k_m')];
    be.statusOverride = { models: [{ id: 'qwen2.5-coder-0.5b-q8_0', state: 'ready', bytes: 1, path: 'p' }, { id: 'refact-1.6b-fim-q4_k_m', state: 'ready', bytes: 1, path: 'p' }] };
    await mount(be, { 'ai.local.model': 'qwen2.5-coder-0.5b-q8_0.gguf', 'ai.local.enabled': true });
    await click(button('Use'));
    expect(be.calls).toEqual(['stop', 'start:refact-1.6b-fim-q4_k_m.gguf']);
    expect(useSettings.getState().values['ai.local.model']).toBe('refact-1.6b-fim-q4_k_m.gguf');
  });

  it('ghost text off (master and local on): Use only changes the selection, no process is started (SC-18)', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'qwen2.5-coder-0.5b-q8_0.gguf';
    be.local = [file('qwen2.5-coder-0.5b-q8_0.gguf', 'qwen2.5-coder-0.5b-q8_0'), file('refact-1.6b-fim-q4_k_m.gguf', 'refact-1.6b-fim-q4_k_m')];
    be.statusOverride = { models: [{ id: 'qwen2.5-coder-0.5b-q8_0', state: 'ready', bytes: 1, path: 'p' }, { id: 'refact-1.6b-fim-q4_k_m', state: 'ready', bytes: 1, path: 'p' }] };
    await mount(be, { 'ai.local.model': 'qwen2.5-coder-0.5b-q8_0.gguf', 'ai.local.enabled': true, 'smart.enabled': true, 'smart.ghostText': false });
    await click(button('Use'));
    expect(be.calls.some((c) => c.startsWith('start'))).toBe(false);
    expect(useSettings.getState().values['ai.local.model']).toBe('refact-1.6b-fim-q4_k_m.gguf');
  });

  it('feature off: switching never starts a process', async () => {
    const be = new FakeBackend();
    be.local = [file('qwen2.5-coder-0.5b-q8_0.gguf', 'qwen2.5-coder-0.5b-q8_0'), file('refact-1.6b-fim-q4_k_m.gguf', 'refact-1.6b-fim-q4_k_m')];
    be.statusOverride = { models: [{ id: 'qwen2.5-coder-0.5b-q8_0', state: 'ready', bytes: 1, path: 'p' }, { id: 'refact-1.6b-fim-q4_k_m', state: 'ready', bytes: 1, path: 'p' }] };
    await mount(be, { 'ai.local.model': 'qwen2.5-coder-0.5b-q8_0.gguf' });
    await click(button('Use'));
    expect(be.calls.some((c) => c.startsWith('start'))).toBe(false);
  });

  it('Delete asks twice; Open models folder, Refresh and Import from file work', async () => {
    const be = new FakeBackend();
    be.local = [file('my-model.gguf', null)];
    await mount(be);
    await click(button('Delete'));
    expect(be.calls).toEqual([]);
    await click(button('Delete?'));
    expect(be.calls).toEqual(['delete:my-model.gguf']);
    await click(button('Open models folder'));
    await click(button('Import from file…'));
    await click(button('Refresh'));
    expect(be.calls).toEqual(['delete:my-model.gguf', 'open', 'import:C:/Downloads/my-model.gguf']);
  });

  it('Test connection shows every step, the timings, memory and output — and the table then shows the measured values', async () => {
    const be = new FakeBackend();
    be.local = [file('qwen2.5-coder-0.5b-q8_0.gguf', 'qwen2.5-coder-0.5b-q8_0')];
    be.statusOverride = { models: [{ id: 'qwen2.5-coder-0.5b-q8_0', state: 'ready', bytes: 1, path: 'p' }, { id: 'refact-1.6b-fim-q4_k_m', state: 'not-downloaded', bytes: 0, path: null }] };
    await mount(be, { 'ai.local.model': 'qwen2.5-coder-0.5b-q8_0.gguf' });
    expect(rows()[0]).toContain('estimate');
    await click(button('Test connection'));
    await flush();
    const ok = host.querySelector('[data-testid=test-ok]');
    expect(ok?.textContent).toMatch(/Start-up .* first token .* total .* memory 300 MB/);
    expect(ok?.textContent).toContain('a + b;');
    expect(host.querySelector('[aria-label="Connection test"]')?.textContent).toContain('health: ok');
    expect(rows()[0]).toContain('measured');
    expect(be.calls).toEqual(['start:qwen2.5-coder-0.5b-q8_0.gguf', 'stop']); // feature off: the test cleans up after itself
  });

  it('Test connection shows the exact error', async () => {
    const be = new FakeBackend();
    be.startError = 'Not enough free memory: 600 MB free, about 1.1 GB needed';
    be.local = [file('qwen2.5-coder-0.5b-q8_0.gguf', 'qwen2.5-coder-0.5b-q8_0')];
    await mount(be, { 'ai.local.model': 'qwen2.5-coder-0.5b-q8_0.gguf' });
    await click(button('Test connection'));
    expect(host.querySelector('[data-testid=test-failed]')?.textContent).toContain('Not enough free memory');
  });
});

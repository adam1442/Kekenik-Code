// @vitest-environment jsdom
import { act, createElement, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', () => ({ platformReady: new Promise(() => undefined), platform: () => ({}) }));
const downloads: { name: string; text: string }[] = [];
vi.mock('@/ui/fileTransfer', () => ({ downloadText: (name: string, text: string) => downloads.push({ name, text }), pickTextFile: () => undefined }));

import type { RemoteAi } from '../../remote';
import type { RemoteConfig, UsageRecord } from '../../remote/types';
import { emptyQuota } from '../../remote/quota';
import { setChatServices } from '../../chat/services';
import { MemoryChatStorage } from '../../chat/storage';
import ProvidersPage from '../../settings/ProvidersPage';
import UsagePage from '../../settings/UsagePage';
import GeneralPage from '../../settings/GeneralPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEY = 'gsk_abcdefghijklmnopqrstuvwxyz0123456789';
const calls: string[] = [];
let host: HTMLElement;
let root: Root;
const flush = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
const render = async (c: ComponentType): Promise<void> => { await act(async () => { root.render(createElement(c)); }); await flush(); };
const button = (name: string): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => b.textContent === name || b.getAttribute('aria-label') === name)!;
const click = async (name: string): Promise<void> => { await act(async () => { button(name).click(); }); await flush(); };

const cfg: RemoteConfig = {
  catalog: { ranking: [], exclude: [], providers: [
    { id: 'groq', name: 'Groq', enabled: true, signup: 'https://console.groq.com/keys', limits: { rpd: 100 } },
    { id: 'mine', name: 'Mine', enabled: true, custom: true, baseUrl: 'http://127.0.0.1:1/v1' },
  ] },
  user: { providers: [{ id: 'groq', enabled: true }] },
  secrets: { groq: 'set' },
};
const record: UsageRecord = { ts: Date.now() - 1000, provider: 'mine', model: 'x', requestId: 'r', status: 'ok', inputTokens: 3, outputTokens: 4, inputEstimated: true, outputEstimated: true, rate: {} };

beforeEach(() => {
  calls.length = 0;
  downloads.length = 0;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  const ai = {
    config: async () => cfg, usage: async () => [record], router: { quotaState: async () => emptyQuota(), chain: async () => [] },
    saveUser: async (change: (u: object) => { order?: string[] }) => void calls.push(`order:${change(cfg.user).order?.join()}`),
    setKey: async (id: string) => void calls.push(`key:${id}`), check: async () => ({ state: 'ok', models: 2 }),
  } as unknown as RemoteAi;
  setChatServices({
    ai: () => ai, storage: new MemoryChatStorage(), consent: async () => ['groq', 'mine'], setConsent: async () => void calls.push('consent'),
    openExternal: async (u) => void calls.push(u), deleteData: async () => void calls.push('delete'),
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  setChatServices(null);
});

describe('settings pages', () => {
  it('Providers: masked key, key link, test, order and an export without keys', async () => {
    await render(ProvidersPage);
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Groq API key"]')!;
    expect([input.type, input.value, input.placeholder]).toEqual(['password', '', '•••••••••••• (saved)']);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, KEY);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Save key');
    expect(calls).toContain('key:groq');
    expect(input.value).toBe('');
    expect(host.innerHTML).not.toContain(KEY);
    await click('Get a key');
    expect(calls).toContain('https://console.groq.com/keys');
    await click('Test');
    expect(host.textContent).toContain('Working: 2 models');
    await click('Move Mine up');
    expect(calls).toContain('order:mine,groq');
    await click('Export settings…');
    expect(downloads[0]!.text).not.toContain(KEY);
  });

  it('Usage: unknown stays unknown, every number has a source, CSV', async () => {
    await render(UsagePage);
    const quota = host.querySelector('table[aria-label="Remaining quota"]')!;
    const mine = [...quota.querySelectorAll('tbody tr')].find((r) => r.textContent!.startsWith('Mine'))!;
    expect([...mine.querySelectorAll('td')].slice(3).map((c) => c.textContent!.trim())).toEqual(['Unknown', 'Unknown', 'Unknown', 'Unknown', 'Unknown']);
    expect(quota.textContent).toContain('Local count');
    expect(host.querySelector('table[aria-label="Requests and tokens"]')!.textContent).toContain('7 Estimate');
    await click('Export requests (CSV)');
    await click('Export quotas (CSV)');
    expect(downloads.map((d) => d.name)).toEqual(['kekenik-ai-requests.csv', 'kekenik-ai-quotas.csv']);
  });

  it('General: deleting needs a confirmation', async () => {
    await render(GeneralPage);
    await click('Delete all AI data…');
    expect(calls).not.toContain('delete');
    await click('Delete everything');
    expect(calls).toEqual(expect.arrayContaining(['delete', 'consent']));
    expect(host.textContent).toContain('All AI data was deleted.');
  });
});

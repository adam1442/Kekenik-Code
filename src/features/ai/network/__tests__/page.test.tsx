// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', () => ({ platformReady: Promise.resolve({}) }));

import { getPage } from '@/features/settings/registry';
import NetworkPage from '../NetworkPage';
import { config, FakeNetwork, probe } from './fakes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;
const flush = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
async function mount(backend: FakeNetwork): Promise<void> {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root!.render(createElement(NetworkPage, { backend })));
  await flush();
}
const button = (name: string): HTMLButtonElement => [...host.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent) === name)!;
const click = async (el: HTMLElement): Promise<void> => { await act(async () => el.click()); await flush(); };
const field = <T extends HTMLElement>(label: string): T => host.querySelector<T>(`[aria-label="${label}"]`)!;

async function type(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): Promise<void> {
  const proto = Object.getPrototypeOf(el) as object;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  await act(async () => void el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })));
  await flush();
}

afterEach(async () => {
  await act(async () => root?.unmount());
  host.remove();
});

describe('AI ▸ Network page', () => {
  it('opening it only reads; the v2rayN address is suggested', async () => {
    const be = new FakeNetwork();
    await mount(be);
    expect(be.calls).toEqual([]);
    expect(field<HTMLInputElement>('Proxy host').value).toBe('127.0.0.1');
    expect(field<HTMLInputElement>('Proxy port').value).toBe('10808');
    expect(host.querySelectorAll('input[name="ai-net-mode"]').length).toBe(4);
    expect(host.querySelector('tr[data-provider="local"]')).toBeNull();
  });

  it('saves the mode, the proxy address and the per-provider route', async () => {
    const be = new FakeNetwork();
    await mount(be);
    await type(field('Proxy port'), '99999');
    expect(button('Apply').disabled).toBe(true);
    await type(field('Proxy port'), '2080');
    await click(button('Apply'));
    await type(field('Route for GROQ'), 'proxy');
    expect(be.status.config).toEqual(config({ manual: { kind: 'socks5', host: '127.0.0.1', port: 2080 }, providers: { groq: 'proxy' } }));
    await type(field('Route for GROQ'), 'auto');
    expect(be.status.config.providers).toEqual({});
    await click(host.querySelectorAll<HTMLInputElement>('input[name="ai-net-mode"]')[0]!);
    expect(be.status.config.mode).toBe('direct');
    expect(field<HTMLSelectElement>('Route for GROQ').disabled).toBe(true);
  });

  it('Test and Test All fill the Doctor table', async () => {
    const be = new FakeNetwork();
    be.answers = (_id, path) => (path === 'direct' ? probe(403) : probe(200));
    await mount(be);
    await click(button('Test GROQ'));
    const row = () => host.querySelector('tr[data-provider="groq"]')!.textContent!;
    expect(row()).toContain('403 Forbidden');
    expect(row()).toContain('OK 120 ms');
    expect(row()).toContain('Auto routing uses the proxy');
    expect(be.calls.filter((c) => c[0] === 'probe').length).toBe(2);
    await click(button('Test All'));
    expect(host.querySelector('tr[data-provider="gemini"]')!.textContent).toContain('403 Forbidden');
  });

  it('manages the built-in Xray: import, subscription, choose, latency, start, log', async () => {
    const be = new FakeNetwork();
    be.status.config = config({ mode: 'xray' });
    await mount(be);
    await type(field('Server links or Xray JSON'), 'vless://secret');
    await click(button('Add Servers'));
    expect(field<HTMLTextAreaElement>('Server links or Xray JSON').value).toBe('');
    expect(host.textContent).toContain('1 server added. 1 entries were skipped');
    expect(field<HTMLInputElement>('Subscription address').type).toBe('password');
    await type(field('Subscription address'), 'https://s.example/token');
    await click(button('Add Subscription'));
    await click(button('Test latency of سرور من'));
    expect(host.textContent).toContain('321 ms');
    await click(button('Start'));
    expect(host.textContent).toContain('Running on 127.0.0.1:5555');
    await click(button('Show log'));
    expect(host.querySelector('pre')!.textContent).toContain('***');
    await click(button('Remove سرور من'));
    expect(be.calls.map((c) => c[0])).toEqual(['import', 'subscription', 'latency', 'start', 'remove']);
  });

  it('offers download and ZIP import when Xray is missing', async () => {
    const be = new FakeNetwork();
    be.status.config = config({ mode: 'xray' });
    be.status.xray.installed = false;
    await mount(be);
    await click(button('Import ZIP…'));
    await click(button('Download'));
    expect(be.calls).toEqual([['install', 'C:/Downloads/Xray-windows-64.zip'], ['install', null]]);
  });

  it('is registered as a lazy settings page', async () => {
    await import('../../register');
    const page = getPage(['AI', 'Network'])!;
    expect(page.title).toBe('Network');
    expect((await page.load!()).default).toBe(NetworkPage);
  });
});

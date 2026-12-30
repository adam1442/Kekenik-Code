import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DisposableStore } from '@/core/disposable';
import { Emitter } from '@/core/events';
import { runInScope } from '@/core/registrationScope';

/** D-02: the lazy-provider registration that MVVM and Postfix share. Documents are replaced with tiny fakes. */
interface FakeModel { lang: string; listeners: Array<(e: { newLanguage: string }) => void>; getLanguageId(): string; onDidChangeLanguage(cb: (e: { newLanguage: string }) => void): void; setLanguage(l: string): void }
const model = (lang: string): FakeModel => {
  const m: FakeModel = {
    lang, listeners: [],
    getLanguageId: () => m.lang,
    onDidChangeLanguage: (cb) => { m.listeners.push(cb); },
    setLanguage: (l) => { m.lang = l; m.listeners.forEach((cb) => cb({ newLanguage: l })); },
  };
  return m;
};
const hoisted = vi.hoisted(() => ({ docs: [] as unknown[], opened: undefined as unknown }));
vi.mock('../documents', async () => {
  const { Emitter: E } = await import('@/core/events');
  hoisted.opened = new E<unknown>();
  return { docEvents: { opened: hoisted.opened }, listDocs: () => hoisted.docs };
});
import { startOnFirstLanguage } from '../startOnFirstLanguage';

const opened = (): Emitter<unknown> => hoisted.opened as Emitter<unknown>;
const doc = (m: FakeModel): { model: FakeModel; path: string } => ({ model: m, path: '/a.txt' });
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

let scope: DisposableStore;
let disposed: number;
const loader = vi.fn(async () => ({ dispose: () => { disposed++; } }));
beforeEach(() => {
  hoisted.docs = [];
  scope = new DisposableStore();
  disposed = 0;
  loader.mockClear();
  loader.mockImplementation(async () => ({ dispose: () => { disposed++; } }));
});
afterEach(() => { scope.dispose(); vi.restoreAllMocks(); });
const start = (): void => runInScope(scope, () => startOnFirstLanguage('csharp', loader, 'test'));

describe('startOnFirstLanguage', () => {
  it('loads nothing until a document in the language is open, then loads exactly once', async () => {
    start();
    await flush();
    expect(loader).not.toHaveBeenCalled();
    opened().fire(doc(model('plaintext')));
    expect(loader).not.toHaveBeenCalled();
    opened().fire(doc(model('csharp')));
    opened().fire(doc(model('csharp')));
    await flush();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('starts for a document that is already open, and for one that later switches to the language', async () => {
    hoisted.docs = [doc(model('csharp'))];
    start();
    await flush();
    expect(loader).toHaveBeenCalledTimes(1);
    scope.dispose();

    scope = new DisposableStore();
    loader.mockClear();
    const m = model('plaintext');
    hoisted.docs = [doc(m)];
    start();
    expect(loader).not.toHaveBeenCalled();
    m.setLanguage('xml');
    expect(loader).not.toHaveBeenCalled();
    m.setLanguage('csharp');
    await flush();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('disabling (disposing the scope) disposes the provider and later documents start nothing', async () => {
    start();
    opened().fire(doc(model('csharp')));
    await flush();
    expect(disposed).toBe(0);
    scope.dispose();
    expect(disposed).toBe(1);
    opened().fire(doc(model('csharp')));
    await flush();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('a provider that finishes loading after the plugin was disabled is disposed at once', async () => {
    let finish!: (d: { dispose(): void }) => void;
    loader.mockImplementation(() => new Promise((r) => { finish = r; }));
    start();
    opened().fire(doc(model('csharp')));
    scope.dispose();
    finish({ dispose: () => { disposed++; } });
    await flush();
    expect(disposed).toBe(1);
  });

  it('enabling again after disabling registers once more', async () => {
    start();
    opened().fire(doc(model('csharp')));
    await flush();
    scope.dispose();
    scope = new DisposableStore();
    hoisted.docs = [doc(model('csharp'))];
    start();
    await flush();
    expect(loader).toHaveBeenCalledTimes(2);
    expect(disposed).toBe(1);
  });

  it('a failed load is logged and retried by the next matching document', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    loader.mockImplementationOnce(async () => { throw new Error('boom'); });
    start();
    opened().fire(doc(model('csharp')));
    await flush();
    expect(warn).toHaveBeenCalledWith('[test] provider registration failed', expect.any(Error));
    opened().fire(doc(model('csharp')));
    await flush();
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

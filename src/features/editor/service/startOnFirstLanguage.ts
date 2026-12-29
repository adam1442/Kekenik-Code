import { adopter } from '@/core/registrationScope';
import { toDisposable } from '@/core/disposable';
import type { Disposable } from '@/platform/types';
import { docEvents, listDocs, type Doc } from './documents';

/**
 * Lazy provider registration shared by built-in features (D-02: MVVM and Postfix had the same 25 lines).
 *
 * Nothing is loaded until the first document in `languageId` is open (or an open document switches to it). Then
 * `loader()` runs exactly once and its result is adopted by the current registration scope, so disabling the plugin
 * disposes the provider. `stopped` turns late callbacks into no-ops after the scope was disposed; a failed load is
 * logged (`[tag] provider registration failed`) and retried on the next matching document.
 *
 * Call it synchronously inside the feature's `register()` (the scope is captured at call time).
 */
export function startOnFirstLanguage(languageId: string, loader: () => Promise<Disposable>, tag: string): void {
  const adopt = adopter();
  let stopped = false;
  adopt(toDisposable(() => { stopped = true; }));
  let started = false;
  function start(): void {
    if (started || stopped) return;
    started = true;
    void loader().then((d) => { adopt(d); }).catch((e) => { started = false; console.warn(`[${tag}] provider registration failed`, e); });
  }
  const watched = new WeakSet<object>();
  function consider(doc: Doc): void {
    if (started) return;
    if (doc.model.getLanguageId() === languageId) { start(); return; }
    if (watched.has(doc.model)) return;
    watched.add(doc.model);
    doc.model.onDidChangeLanguage((e) => { if (e.newLanguage === languageId) start(); });
  }
  docEvents.opened.event(consider);
  listDocs().forEach(consider);
}

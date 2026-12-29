import { isDecompiledCachePath } from '@/features/decompile/virtualDocs';
import type * as M from 'monaco-editor';
import { Emitter } from '@/core/events';
import { createLogger } from '@/core/log';
import { saveEvents } from '@/features/editor/service/saveService';
import { normalizeKey } from '@/platform/path';
import { modelPath, toLspRange, wireUri } from './adapters/convert';
import type { LspClient } from './LspClient';

const log = createLogger('lsp.sync');
const MAX_INCREMENTAL = 64;

/**
 * LSP content changes for a Monaco change event. Monaco's `changes` are relative to the pre-event text and
 * non-overlapping; LSP applies them sequentially, so they are sent sorted by offset DESCENDING (later edits first never
 * shift earlier ones). Ties, flushes or huge lists fall back to the full text.
 */
export function contentChangesFor(model: M.editor.ITextModel, e: M.editor.IModelContentChangedEvent, syncKind: number): { range?: unknown; rangeLength?: number; text: string }[] {
  const sorted = e.changes.length > 1 ? [...e.changes].sort((a, b) => b.rangeOffset - a.rangeOffset) : e.changes;
  let tie = false;
  for (let i = 1; i < sorted.length; i++) if (sorted[i].rangeOffset === sorted[i - 1].rangeOffset) tie = true;
  if (syncKind !== 2 || e.isFlush || tie || sorted.length > MAX_INCREMENTAL) return [{ text: model.getValue() }];
  return sorted.map((c) => ({ range: toLspRange(c.range), rangeLength: c.rangeLength, text: c.text }));
}

/**
 * Keeps the server's view of open documents identical to the Monaco models.
 * Monaco's `changes` are relative to the pre-event text and non-overlapping; LSP applies them sequentially, so they are
 * sent sorted by offset DESCENDING (later edits first never shift earlier ones). Ties or huge lists fall back to full text.
 */
export class DocumentSync {
  readonly onDidOpen = new Emitter<M.editor.ITextModel>();
  readonly onDidClose = new Emitter<M.editor.ITextModel>();
  readonly onDidChange = new Emitter<M.editor.ITextModel>();
  private readonly open = new Map<string, { model: M.editor.ITextModel; sub: M.IDisposable }>();
  private subs: M.IDisposable[] = [];
  private offSave: (() => void) | null = null;
  private disposed = false;
  constructor(
    private readonly monaco: typeof M,
    private readonly client: LspClient,
    private readonly languages: ReadonlySet<string>,
  ) {
  }

  start(): void {
    if (this.disposed) return;
    const ed = this.monaco.editor;
    this.subs.push(
      ed.onDidCreateModel((m) => this.maybeOpen(m)),
      ed.onWillDisposeModel((m) => this.close(m)),
      ed.onDidChangeModelLanguage(({ model }) => (this.languages.has(model.getLanguageId()) ? this.maybeOpen(model) : this.close(model))),
    );
    // Only real saves: `dirtyChanged` also fires when undo or a reload brings the buffer back to the saved version.
    this.offSave = saveEvents.afterSave.event(({ path }) => this.didSave(path));
    ed.getModels().forEach((m) => this.maybeOpen(m));
  }

  isOpen(model: M.editor.ITextModel): boolean {
    return this.open.has(wireUri(model));
  }
  openModels(): M.editor.ITextModel[] {
    return Array.from(this.open.values(), (o) => o.model);
  }

  /**
   * Closes the open documents among `paths`, runs `between`, then opens them again. Servers ignore a “file created”
   * event for an open document (and may have loaded it as a loose file), so it has to be re-announced.
   */
  reopen(paths: readonly string[], between: () => void): void {
    const keys = new Set(paths.map(normalizeKey));
    const models = this.openModels().filter((m) => keys.has(normalizeKey(modelPath(m))));
    models.forEach((m) => this.close(m));
    between();
    models.forEach((m) => this.maybeOpen(m));
  }

  dispose(): void {
    this.disposed = true;
    this.subs.forEach((s) => s.dispose());
    this.subs = [];
    this.offSave?.();
    for (const { model, sub } of this.open.values()) {
      sub.dispose();
      this.onDidClose.fire(model);
    }
    this.open.clear();
  }

  private didSave(path: string): void {
    const key = normalizeKey(path);
    const model = this.openModels().find((m) => normalizeKey(modelPath(m)) === key);
    if (!model || model.isDisposed()) return;
    // The buffer, not the written bytes: it is what the server already has, even if the user typed during the write.
    this.client.notify('textDocument/didSave', { textDocument: { uri: wireUri(model) }, ...(this.client.wantsSaveText() ? { text: model.getValue() } : {}) });
  }

  private maybeOpen(model: M.editor.ITextModel): void {
    if (model.uri.scheme !== 'file' || !this.languages.has(model.getLanguageId())) return;
    if (isDecompiledCachePath(modelPath(model))) return;
    const uri = wireUri(model);
    if (this.open.has(uri)) return;
    this.client.notify('textDocument/didOpen', { textDocument: { uri, languageId: model.getLanguageId(), version: model.getVersionId(), text: model.getValue() } });
    const sub = model.onDidChangeContent((e) => this.change(model, uri, e));
    this.open.set(uri, { model, sub });
    log.debug('didOpen', modelPath(model));
    this.onDidOpen.fire(model);
  }

  private close(model: M.editor.ITextModel): void {
    const uri = wireUri(model);
    const o = this.open.get(uri);
    if (!o) return;
    o.sub.dispose();
    this.open.delete(uri);
    this.client.notify('textDocument/didClose', { textDocument: { uri } });
    this.onDidClose.fire(model);
  }

  private change(model: M.editor.ITextModel, uri: string, e: M.editor.IModelContentChangedEvent): void {
    const contentChanges = contentChangesFor(model, e, this.client.syncKind());
    const params: Record<string, unknown> = { textDocument: { uri, version: e.versionId }, contentChanges };
    this.client.notify('textDocument/didChange', params);
    this.onDidChange.fire(model);
  }
}

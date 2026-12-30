/**
 * FileIndexService — feeds Go To File (agent 7).
 * `files()` returns paths RELATIVE to `root` (the shared prefix is stored once; use `absolute(rel)`), forward slashes.
 * Built incrementally in the background through SearchService.listFiles (2 000-path chunks, yielding between chunks,
 * cancellable) and kept fresh from the workspace watcher. More than 300 000 files → warning + heavy dirs excluded.
 */
import { platformReady } from '@/app/services';
import { Emitter } from '@/core/events';
import { dirname, isUnder, join, normalizeKey, relative } from '@/platform/path';
import { notify } from '@/state/notifications.store';
import { create } from 'zustand';
import { workspaceWatcher } from './workspaceWatcher';
import type { FsChange } from '@/platform/types';
import { ignoredDirList } from '@/platform/ignoredDirs';

export type FileIndexState = 'idle' | 'indexing' | 'ready' | 'capped';
export const FILE_INDEX_CAP = 300_000;
const CHUNK = 2000;
/** Watcher changes kept while the first scan runs; more than this → the scan is repeated instead (M-07). */
const MAX_QUEUED = 100_000;
const BASE_EXCLUDE = ignoredDirList();

export const useFileIndexState = create<{ state: FileIndexState; count: number }>(() => ({ state: 'idle', count: 0 }));
const yieldMain = (): Promise<void> => new Promise((r) => (typeof requestIdleCallback === 'function' ? requestIdleCallback(() => r(), { timeout: 50 }) : setTimeout(r, 0)));

class FileIndexService {
  private set = new Set<string>();
  private cached: string[] | null = null;
  private abort: AbortController | null = null;
  private unwatch: (() => void) | null = null;
  private extraExclude: string[] = [];
  private notifyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Changes reported by the watcher while `build()` is running (M-07). */
  private queued: FsChange[] = [];
  private queueLost = false;
  private readonly emitter = new Emitter<void>();
  root = '';
  readonly onDidChange = this.emitter.event;

  get state(): FileIndexState { return useFileIndexState.getState().state; }
  get ready(): boolean { return this.state === 'ready' || this.state === 'capped'; }
  files(): readonly string[] { return (this.cached ??= Array.from(this.set)); }
  absolute(rel: string): string { return join(this.root, rel); }
  excluded(): readonly string[] { return this.extraExclude; }

  private changed(): void {
    this.cached = null;
    this.notifyTimer ??= setTimeout(() => {
      this.notifyTimer = null;
      useFileIndexState.setState({ count: this.set.size });
      this.emitter.fire();
    }, 100);
  }

  async start(root: string): Promise<void> {
    this.stop();
    this.root = root;
    this.extraExclude = [];
    this.queued = [];
    this.queueLost = false;
    this.unwatch = workspaceWatcher.subscribe((b) => void this.onBatch(b));
    await this.build();
  }

  stop(): void {
    this.abort?.abort();
    this.abort = null;
    this.unwatch?.();
    this.unwatch = null;
    this.set = new Set();
    this.cached = null;
    this.queued = [];
    this.queueLost = false;
    useFileIndexState.setState({ state: 'idle', count: 0 });
    this.emitter.fire();
  }

  private async build(): Promise<void> {
    const ctl = new AbortController();
    this.abort = ctl;
    this.set = new Set();
    useFileIndexState.setState({ state: 'indexing', count: 0 });
    const search = (await platformReady).search;
    const prefix = `${this.root.replace(/\/$/, '')}/`;
    let overflow = false;
    const perTop = new Map<string, number>();
    for await (const chunk of search.listFiles(this.root, { exclude: [...BASE_EXCLUDE, ...this.extraExclude], respectGitignore: true }, ctl.signal)) {
      if (ctl.signal.aborted) return;
      for (let i = 0; i < chunk.length; i += CHUNK) {
        for (const p of chunk.slice(i, i + CHUNK)) {
          const rel = p.startsWith(prefix) ? p.slice(prefix.length) : relative(this.root, p);
          this.set.add(rel);
          const top = rel.split('/')[0];
          perTop.set(top, (perTop.get(top) ?? 0) + 1);
        }
        if (this.set.size > FILE_INDEX_CAP) { overflow = true; break; }
        useFileIndexState.setState({ count: this.set.size });
        await yieldMain();
      }
      if (overflow) break;
    }
    if (ctl.signal.aborted) return;
    if (overflow && this.extraExclude.length === 0) {
      const heavy = Array.from(perTop.entries()).sort((a, b) => b[1] - a[1]).filter(([, n]) => n > FILE_INDEX_CAP / 6).slice(0, 5).map(([d]) => d);
      this.extraExclude = heavy.length ? heavy : Array.from(perTop.keys()).slice(0, 1);
      notify({ kind: 'warning', title: 'Workspace has more than 300 000 files', message: `Excluded from the file index: ${this.extraExclude.join(', ')}.`, timeoutMs: 9000 });
      await this.build();
      return;
    }
    // Changes that happened during the scan are applied in order before the index is declared ready. Events that
    // arrive meanwhile are still queued (state is `indexing`), so the loop picks them up too.
    while (this.queued.length && !this.queueLost) {
      const pending = this.queued;
      this.queued = [];
      await this.apply(pending);
      if (ctl.signal.aborted) return;
    }
    if (ctl.signal.aborted) return;
    if (this.queueLost) {
      this.queueLost = false;
      this.queued = [];
      await this.build();
      return;
    }
    useFileIndexState.setState({ state: overflow ? 'capped' : 'ready', count: this.set.size });
    this.changed();
  }

  private ignored(rel: string): boolean {
    const segs = rel.split('/');
    return segs.some((s) => BASE_EXCLUDE.includes(s)) || this.extraExclude.includes(segs[0]);
  }

  private async onBatch(batch: FsChange[]): Promise<void> {
    if (!this.root) return;
    if (this.state === 'indexing') {
      if (this.queued.length + batch.length > MAX_QUEUED) { this.queued = []; this.queueLost = true; }
      else if (!this.queueLost) this.queued.push(...batch);
      return;
    }
    await this.apply(batch);
  }

  private async apply(batch: FsChange[]): Promise<void> {
    const fs = (await platformReady).fs;
    const rel = (p: string): string => relative(this.root, p);
    // L-03: nothing is removed from `set` while the batch is walked. Dropped paths are recorded with the sequence
    // number of the event, additions are collected, and the set is scanned ONCE at the end.
    let seq = 0;
    const dropped = new Map<string, number>(); // rel path (file or directory) -> last event that dropped it
    const added: { rel: string; seq: number }[] = [];
    const drop = (p: string): void => { dropped.set(rel(p), seq); };
    const add = async (p: string, depth = 0): Promise<void> => {
      if (!isUnder(this.root, p) || this.ignored(rel(p)) || this.set.size + added.length >= FILE_INDEX_CAP) return;
      const st = await fs.stat(p);
      if (!st) return;
      if (st.kind === 'dir') {
        if (depth > 12) return;
        for (const e of await fs.readDir(p)) await add(e.path, depth + 1);
      } else added.push({ rel: rel(p), seq });
    };
    for (const c of batch) {
      seq++;
      try {
        if (c.type === 'deleted') drop(c.path);
        else if (c.type === 'renamed') {
          if (c.oldPath) drop(c.oldPath);
          await add(c.path);
        } else if (c.type === 'created') await add(c.path);
      } catch { /* racing deletes are expected while building */ }
    }
    // Last drop event covering `r` (the path itself or any ancestor directory), or 0.
    const droppedAt = (r: string): number => {
      if (!dropped.size) return 0;
      let last = dropped.get(r) ?? 0;
      for (let i = r.indexOf('/'); i !== -1; i = r.indexOf('/', i + 1)) last = Math.max(last, dropped.get(r.slice(0, i)) ?? 0);
      return last;
    };
    let dirty = false;
    if (dropped.size) {
      for (const f of this.set) if (droppedAt(f) > 0) { this.set.delete(f); dirty = true; }
    }
    for (const a of added) {
      if (droppedAt(a.rel) > a.seq) continue; // removed again later in the same batch
      if (!this.set.has(a.rel)) { this.set.add(a.rel); dirty = true; }
    }
    if (dirty) this.changed();
  }

  /** Directory of an indexed file (helper for agent 7). */
  dirOf(rel: string): string { return dirname(this.absolute(rel)); }
  has(abs: string): boolean { return this.set.has(relative(this.root, abs)); }
  keyOf(abs: string): string { return normalizeKey(abs); }
}

export const fileIndex = new FileIndexService();

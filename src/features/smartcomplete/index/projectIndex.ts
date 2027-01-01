import { CsIndex } from '@/features/xaml/project/csindex/csIndex';
import { TypeQuery } from '@/features/xaml/project/csindex/typeQuery';
import type { CsMember, CsType, TypeInfo } from '@/features/xaml/project/csindex/types';
import { fnv1a } from '../storage';
import { parseFile, type Parsed } from './parseFile';
import { emptyGuard, NGRAM_ORDER, type Extras, type GuardStats, type MethodBody, type XamlInfo } from './extract';

/**
 * In-memory project knowledge for Smart Completion. Declarations live in the XAML feature's `CsIndex` (types, members,
 * signatures, bases, usings, `DataContext` hints, toolkit-generated members); this class adds method bodies, guard habits,
 * the n-gram table and view↔view-model links, keeps a memory budget, and frees everything in `dispose()`.
 *
 * `mode: 'file'` keeps only the most recent file (used when "Index the project" is off): the current file is always known,
 * the rest of the project is not scanned.
 */
export type IndexState = 'empty' | 'building' | 'ready' | 'capped';
export interface InpcPattern { kind: 'setter' | 'raiser' | 'reactive'; method: string }
export interface CommandPattern { type: string; generic: boolean; asyncType: string | null }

const SETTERS = /^(SetProperty|Set|SetField|SetValue|SetAndNotify|SetAndRaise|Assign|SetIfChanged)$/;
const RAISERS = /^(OnPropertyChanged|RaisePropertyChanged|NotifyPropertyChanged|RaisePropertyChange|OnPropertyChange|NotifyOfPropertyChange|FirePropertyChanged)$/;
const TOOLKIT_BASES = /^(ObservableObject|ObservableRecipient|ObservableValidator|BindableBase|ViewModelBase|ViewModelBase<.*>)$/;
const COMMAND_TYPES = /^(RelayCommand|DelegateCommand|AsyncRelayCommand|AsyncCommand|ReactiveCommand|ActionCommand|SimpleCommand|Command)(?:<.*>)?$/;
const STALE_OK_FILES = 200;
const PACK = 1024;
/** Estimate divisor for the number of n-gram keys a memory limit allows. */
const NGRAM_CAP_BYTES = 220;
const hash32 = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 2; // a small integer in V8: no boxing
};
const STALE_MS = 10_000;
const key = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

/** Per-item costs (bytes) for the *estimate* below, calibrated against the V8 heap with `scripts/bench-index`. Still a model, not a measurement. */
const COST = { file: 1000, type: 900, member: 370, name: 48, ngramKey: 48, token: 4, vocab: 70, xaml: 200, binding: 100, memo: 512 };
const strCost = (o: object): number => Object.values(o).reduce<number>((n, v) => n + (typeof v === 'string' ? v.length * 2 : 8), 0);

export class ProjectIndex {
  readonly cs = new CsIndex(key);
  readonly q = new TypeQuery(this.cs);
  state: IndexState = 'empty';
  version = 0;
  disposed = false;
  private extras = new Map<string, Extras & { bytes: number; bodyBytes: number }>();
  private bodyBytes = 0;
  private xaml = new Map<string, XamlInfo>();
  private xamlCost = new Map<string, number>();
  private names = new Map<string, number>();
  private fileNames = new Map<string, string[]>();
  /**
   * n-gram table: hash of the context → successor(s). Most contexts have exactly one successor, kept as one number
   * (`id * PACK + count`); a `Map<id, count>` only for the others. Strings and a Map per key cost ~8× the memory.
   */
  private ngram = new Map<number, number | Map<number, number>>();
  private ngramKeys = 0;
  /** What each file added to the n-gram table, as interned token ids: update / removal subtracts exactly that (no double counting). */
  private fileTokens = new Map<string, Uint32Array>();
  private vocab = new Map<string, { id: number; ref: number }>();
  private vocabList: string[] = [];
  private freeIds: number[] = [];
  private tokenBytes = 0;
  private bytesNow = 0;
  private xamlBytes = 0;
  private memo = new Map<string, { v: number; at: number; value: unknown }>();

  constructor(private readonly opts: { maxBytes: number; mode?: 'project' | 'file' }) {}

  get mode(): 'project' | 'file' { return this.opts.mode ?? 'project'; }
  get maxBytes(): number { return this.opts.maxBytes; }
  /**
   * ESTIMATED size of everything the index keeps (declarations, names, bodies, XAML, n-gram table with the per-file contributions,
   * query caches) from per-item cost constants. It is an accounting model for the budget — not the real heap usage.
   */
  get bytes(): number {
    return this.bytesNow + this.xamlBytes + this.ngramKeys * COST.ngramKey + this.tokenBytes + this.vocab.size * COST.vocab + this.names.size * COST.name + this.memo.size * COST.memo;
  }
  /** Files held by the index (C# and XAML, counted once per path). */
  get fileCount(): number { let n = this.extras.size; for (const k of this.xaml.keys()) if (!this.extras.has(k)) n++; return n; }
  has(path: string): boolean { return this.extras.has(key(path)); }

  /** Returns false when over budget (the caller stops scanning) or nothing changed. Parses on the calling thread. */
  setCs(path: string, text: string, stamp?: string, opts: { ngram?: boolean } = {}): boolean {
    if (this.disposed) return false;
    const k = key(path);
    if (this.mode === 'file') this.evictOthers(k);
    const full = stamp ?? fnv1a(text);
    const known = this.cs.fileInfo(path);
    if (this.extras.has(k) ? known?.stamp === full && known.size === text.length : this.overBudget()) return false;
    return this.apply(parseFile(path, text, { stamp: full, ngram: opts.ngram }), opts);
  }
  setXaml(path: string, text: string): void {
    if (this.disposed) return;
    if (this.mode === 'file') this.evictOthers(key(path));
    if (!this.xaml.has(key(path)) && this.overBudget()) return;
    this.apply(parseFile(path, text));
  }
  private overBudget(): boolean {
    if (this.mode !== 'project' || this.bytes <= this.opts.maxBytes) return false;
    this.state = 'capped';
    return true;
  }
  /** Merges a parse result (from this thread or the worker). Cheap: no tokenizing or parsing here. */
  apply(parsed: Parsed, opts: { ngram?: boolean } = {}): boolean {
    if (this.disposed) return false;
    const { path } = parsed;
    const k = key(path);
    if (this.mode === 'file') this.evictOthers(k);
    if (parsed.kind === 'xaml') {
      if (!this.xaml.has(k) && this.overBudget()) return false;
      const info = parsed.info;
      this.xamlBytes -= this.xamlCost.get(k) ?? 0;
      const cost = info.bindings.reduce((n, b) => n + COST.binding + strCost(b), COST.xaml + strCost({ p: info.path, c: info.cls ?? '', v: info.vmType ?? '' }));
      this.xaml.set(k, info);
      this.xamlCost.set(k, cost);
      this.xamlBytes += cost;
      this.version++;
      return true;
    }
    const isNew = !this.extras.has(k);
    if (isNew && this.overBudget()) return false;
    const ex = parsed.extras;
    this.cs.setParsed(path, parsed.info);
    const old = this.extras.get(k);
    if (old) this.bytesNow -= old.bytes;
    // the method bodies are by far the largest thing kept per file: stop keeping them beyond half of the budget
    const bodyList = this.bodyBytes < this.opts.maxBytes / 2 || this.mode === 'file' ? ex.bodies : [];
    const bodyBytes = bodyList.reduce((n, b) => n + b.body.length * 2 + 200, 0);
    this.bodyBytes += bodyBytes - (old?.bodyBytes ?? 0);
    const bytes = bodyBytes + COST.file;
    this.extras.set(k, { guard: ex.guard, bodies: bodyList, bytes, bodyBytes, tokens: [] });
    this.bytesNow += bytes;
    // `ngram: false` (the open file being refreshed on every keystroke) keeps the file's earlier contribution untouched: never counted twice
    if (opts.ngram !== false) {
      this.dropNgram(k);
      if (this.bytes < this.opts.maxBytes) this.addNgram(k, ex.tokens);
    }
    this.refreshNames(k, path);
    this.version++;
    if (this.state === 'empty') this.state = 'building';
    // merge now, file by file: otherwise the first query after a scan merges thousands of types at once
    this.cs.getType('');
    return true;
  }
  /** One operation that takes a file out of EVERYTHING the index derives from it: declarations, bodies, guard stats, names, n-gram share, XAML. */
  private evict(k: string): void {
    const old = this.extras.get(k);
    if (old) { this.bytesNow -= old.bytes; this.bodyBytes -= old.bodyBytes; }
    this.extras.delete(k);
    this.dropNgram(k);
    this.dropNames(k);
    this.xamlBytes -= this.xamlCost.get(k) ?? 0;
    this.xamlCost.delete(k);
    this.xaml.delete(k);
    this.cs.removeFile(k);
  }
  private evictOthers(keep: string): void {
    for (const other of new Set([...this.extras.keys(), ...this.xaml.keys()])) if (other !== keep) { this.evict(other); this.version++; }
  }
  remove(path: string): void {
    this.evict(key(path));
    this.version++;
  }
  /**
   * Applies a changed memory limit to the data already held. Lowering it evicts the oldest files until the estimate is back under
   * 85 % of the new limit and marks the index `capped` (scanning stops adding). Raising it does not resume a finished scan:
   * the owner rebuilds the index when it wants the extra room used.
   */
  setMaxBytes(maxBytes: number): void {
    if (this.disposed || maxBytes === this.opts.maxBytes) return;
    this.opts.maxBytes = maxBytes;
    if (this.bytes <= maxBytes) return;
    const target = maxBytes * 0.85;
    for (const k of new Set([...this.extras.keys(), ...this.xaml.keys()])) {
      if (this.bytes <= target) break;
      this.evict(k);
    }
    this.state = 'capped';
    this.version++;
  }
  markReady(): void { if (!this.disposed && this.state !== 'capped') this.state = 'ready'; }

  private dropNames(k: string): void {
    for (const n of this.fileNames.get(k) ?? []) { const c = (this.names.get(n) ?? 1) - 1; if (c <= 0) this.names.delete(n); else this.names.set(n, c); }
    this.fileNames.delete(k);
  }
  private refreshNames(k: string, path: string): void {
    this.dropNames(k);
    const list: string[] = [];
    let decl = 0;
    for (const t of this.cs.fileInfo(path)?.types ?? []) {
      list.push(t.name);
      decl += COST.type + t.name.length * 2;
      for (const m of t.members) { decl += COST.member + (m.name?.length ?? 0) * 2 + (m.type?.length ?? 0) * 2; if (m.name) list.push(m.name); }
    }
    for (const n of list) this.names.set(n, (this.names.get(n) ?? 0) + 1);
    this.fileNames.set(k, list);
    const ex = this.extras.get(k);
    if (ex) { ex.bytes += decl; this.bytesNow += decl; }
  }
  /** A declared type or member name anywhere in the indexed project. */
  hasSymbol(name: string): boolean { return this.names.has(name); }

  // ── n-gram ──
  private intern(tok: string): number {
    const e = this.vocab.get(tok);
    if (e) { e.ref++; return e.id; }
    const id = this.freeIds.pop() ?? this.vocabList.length;
    this.vocabList[id] = tok;
    this.vocab.set(tok, { id, ref: 1 });
    return id;
  }
  private release(id: number): void {
    const tok = this.vocabList[id];
    const e = this.vocab.get(tok);
    if (!e) return;
    if (--e.ref <= 0) { this.vocab.delete(tok); this.vocabList[id] = ''; this.freeIds.push(id); }
  }
  private addNgram(k: string, tokens: string[]): void {
    if (tokens.length === 0) return;
    const ids = Uint32Array.from(tokens, (t) => this.intern(t));
    this.fileTokens.set(k, ids);
    this.tokenBytes += tokens.length * COST.token;
    this.countNgram(tokens, ids, 1);
  }
  private dropNgram(k: string): void {
    const ids = this.fileTokens.get(k);
    if (!ids) return;
    this.fileTokens.delete(k);
    this.tokenBytes -= ids.length * COST.token;
    const tokens = Array.from(ids, (id) => this.vocabList[id]);
    this.countNgram(tokens, ids, -1);
    for (const id of ids) this.release(id);
  }
  /** Adds (+1) or subtracts (-1) the n-gram counts of one token stream. Subtraction mirrors the addition; entries never go below zero. */
  private countNgram(tokens: string[], ids: Uint32Array, sign: 1 | -1): void {
    const cap = Math.max(2000, Math.floor(this.opts.maxBytes / NGRAM_CAP_BYTES));
    for (let i = NGRAM_ORDER; i < tokens.length; i++) {
      const next = ids[i];
      const k = hash32(ngramKey(tokens, i));
      const e = this.ngram.get(k);
      if (sign > 0) {
        if (e === undefined) { if (this.ngramKeys >= cap) continue; this.ngram.set(k, next * PACK + 1); this.ngramKeys++; }
        else if (typeof e !== 'number') e.set(next, (e.get(next) ?? 0) + 1);
        else if (Math.floor(e / PACK) === next && e % PACK < PACK - 1) this.ngram.set(k, e + 1);
        else { const m = new Map([[Math.floor(e / PACK), e % PACK]]); m.set(next, (m.get(next) ?? 0) + 1); this.ngram.set(k, m); }
        continue;
      }
      if (e === undefined) continue;
      if (typeof e === 'number') {
        if (Math.floor(e / PACK) !== next) continue;
        if (e % PACK > 1) this.ngram.set(k, e - 1);
        else { this.ngram.delete(k); this.ngramKeys--; }
        continue;
      }
      const c = e.get(next);
      if (!c) continue;
      if (c <= 1) { e.delete(next); if (e.size === 0) { this.ngram.delete(k); this.ngramKeys--; } } else e.set(next, c - 1);
    }
  }
  ngramNext(ctx: string[]): Map<string, number> | undefined {
    if (ctx.length < NGRAM_ORDER) return undefined;
    const e = this.ngram.get(hash32(ctx.slice(-NGRAM_ORDER).map((t) => t.trim()).join('\u0001')));
    if (e === undefined) return undefined;
    if (typeof e === 'number') return new Map([[this.vocabList[Math.floor(e / PACK)], e % PACK]]);
    return new Map(Array.from(e, ([id, n]) => [this.vocabList[id], n]));
  }

  // ── queries ──
  private cached<T>(name: string, f: () => T): T {
    const m = this.memo.get(name);
    // Every indexed file and every keystroke bumps `version`. In a large project, whole-index aggregates are only
    // recomputed every few seconds: they describe habits, so a slightly old answer is as good.
    if (m && (m.v === this.version || (this.extras.size > STALE_OK_FILES && Date.now() - m.at < STALE_MS))) return m.value as T;
    const value = f();
    this.memo.set(name, { v: this.version, at: Date.now(), value });
    return value;
  }
  typeNamed(simple: string): TypeInfo[] { return this.cs.typesByName(simple.replace(/<.*$/, '').replace(/^.*\./, '')); }
  bodies(): MethodBody[] { return this.cached('bodies', () => [...this.extras.values()].flatMap((e) => e.bodies)); }
  guardStats(): GuardStats {
    return this.cached('guard', () => { const g = emptyGuard(); for (const e of this.extras.values()) for (const k of Object.keys(g) as (keyof GuardStats)[]) g[k] += e.guard[k]; return g; });
  }
  /** Member names visible on `info` including inherited; `open` = some base is unknown (an external library). */
  membersOf(info: TypeInfo): { members: CsMember[]; open: boolean } {
    const r = this.q.membersOfAll(info);
    return { members: r.members.map((m) => m.member), open: r.open };
  }

  /** How property change notification is done in the class (or its bases). `null` = the class is not observable. */
  inpcFor(info: TypeInfo | undefined, bases: string[] = []): InpcPattern | null {
    const { members } = info ? this.membersOf(info) : { members: [] as CsMember[] };
    const setter = members.find((m) => m.kind === 'method' && SETTERS.test(m.name) && m.params.length >= 2);
    if (setter) return { kind: 'setter', method: setter.name };
    const chain = [...bases, ...(info ? this.q.basesOf(info) : [])].map((b) => b.replace(/^.*\./, ''));
    if (chain.some((b) => TOOLKIT_BASES.test(b))) return { kind: 'setter', method: 'SetProperty' };
    if (chain.some((b) => /^ReactiveObject$/.test(b))) return { kind: 'reactive', method: 'RaiseAndSetIfChanged' };
    const raiser = members.find((m) => m.kind === 'method' && RAISERS.test(m.name) && m.params.length <= 1);
    if (raiser) return { kind: 'raiser', method: raiser.name };
    // an ancestor in the project may be observable although this type's bases are resolved only by name
    for (const b of chain) for (const t of this.typeNamed(b)) { if (t === info) continue; const r = this.membersOf(t).members.find((m) => m.kind === 'method' && (SETTERS.test(m.name) && m.params.length >= 2 || RAISERS.test(m.name))); if (r) return { kind: SETTERS.test(r.name) ? 'setter' : 'raiser', method: r.name }; }
    return null;
  }

  /**
   * The command class the project already uses. When several coexist (RelayCommand + DelegateCommand) the one that is used
   * by the most `…Command` properties wins (a declaration alone counts less); ties go to the first one found.
   */
  commandPattern(): CommandPattern | null {
    return this.cached('cmd', () => {
      const plain = new Map<string, number>();
      const asyncs = new Map<string, number>();
      const genericNames = new Set<string>();
      const bump = (m: Map<string, number>, k: string, n: number): void => { m.set(k, (m.get(k) ?? 0) + n); };
      for (const t of this.cs.allTypes()) {
        if (COMMAND_TYPES.test(t.name) && t.kind !== 'interface') {
          bump(/^Async/.test(t.name) ? asyncs : plain, t.name, 1);
          if (t.generics.length > 0) genericNames.add(t.name);
        }
        if (t.kind !== 'class') continue;
        for (const m of t.members) {
          if ((m.kind !== 'property' && m.kind !== 'field') || !/Command$/.test(m.name) || m.source !== 'declared') continue;
          const tn = m.type.replace(/<.*$/, '');
          if (!COMMAND_TYPES.test(tn)) continue;
          bump(/^Async/.test(tn) ? asyncs : plain, tn, 3);
          if (m.type.includes('<')) genericNames.add(tn);
        }
      }
      const best = (m: Map<string, number>): string | null => { let r: string | null = null; let n = 0; for (const [k, v] of m) if (v > n) { r = k; n = v; } return r; };
      const type = best(plain);
      if (!type) return null;
      return { type, generic: genericNames.has(type), asyncType: best(asyncs) };
    });
  }

  /** XAML files whose DataContext is (by `d:DataContext` / `DataContext` / code-behind hint / naming convention) the type called `vmName`. */
  viewsOf(vmName: string): XamlInfo[] {
    const map = this.cached('views', () => {
      const m = new Map<string, XamlInfo[]>();
      for (const x of this.xaml.values()) {
        const vm = this.viewModelNameOf(x);
        if (vm) (m.get(vm) ?? m.set(vm, []).get(vm)!).push(x);
      }
      return m;
    });
    return map.get(vmName) ?? [];
  }
  private viewModelNameOf(x: XamlInfo): string | undefined {
    if (x.vmType) return x.vmType;
    const viewType = x.cls ? this.cs.getType(x.cls) : undefined;
    const hint = viewType?.parts.flatMap((p: CsType) => p.dcHints)[0];
    if (hint) return hint.text.replace(/<.*$/, '').replace(/^.*\./, '');
    const base = (x.cls ?? '').replace(/^.*\./, '').replace(/(View|Window|Page|Control|UserControl|Dialog)$/, '');
    if (!base) return undefined;
    for (const cand of [`${base}ViewModel`, `${base}VM`, `${base}ViewModel`.replace('ViewModel', 'Model')]) if (this.cs.typesByName(cand).length) return cand;
    return undefined;
  }
  xamlFiles(): XamlInfo[] { return [...this.xaml.values()]; }

  /** `bytes` is the ESTIMATE described on the `bytes` getter, `maxBytes` the limit it is compared with. */
  stats(): { files: number; xaml: number; types: number; bytes: number; maxBytes: number; ngramKeys: number; state: IndexState } {
    return { files: this.extras.size, xaml: this.xaml.size, types: this.cs.stats().types, bytes: this.bytes, maxBytes: this.opts.maxBytes, ngramKeys: this.ngramKeys, state: this.state };
  }

  /** Releases everything (the object is unusable afterwards). */
  dispose(): void {
    this.disposed = true;
    this.cs.clear();
    this.extras.clear();
    this.xaml.clear();
    this.xamlCost.clear();
    this.names.clear();
    this.fileNames.clear();
    this.ngram.clear();
    this.fileTokens.clear();
    this.vocab.clear();
    this.vocabList.length = 0;
    this.freeIds.length = 0;
    this.tokenBytes = 0;
    this.xamlBytes = 0;
    this.memo.clear();
    this.ngramKeys = 0;
    this.bytesNow = 0;
    this.bodyBytes = 0;
    this.state = 'empty';
  }
}

export function ngramKey(tokens: string[], i: number): string {
  let k = '';
  for (let j = i - NGRAM_ORDER; j < i; j++) k += (j > i - NGRAM_ORDER ? '\u0001' : '') + tokens[j].trim();
  return k;
}

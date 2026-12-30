import { CsIndex } from '@/features/xaml/project/csindex/csIndex';
import { TypeQuery } from '@/features/xaml/project/csindex/typeQuery';
import type { CsMember, CsType, TypeInfo } from '@/features/xaml/project/csindex/types';
import { fnv1a } from '../storage';
import { emptyGuard, extractExtras, extractXaml, NGRAM_ORDER, type Extras, type GuardStats, type MethodBody, type XamlInfo } from './extract';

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
const key = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

export class ProjectIndex {
  readonly cs = new CsIndex(key);
  readonly q = new TypeQuery(this.cs);
  state: IndexState = 'empty';
  version = 0;
  disposed = false;
  private extras = new Map<string, Extras & { bytes: number }>();
  private xaml = new Map<string, XamlInfo>();
  private names = new Map<string, number>();
  private fileNames = new Map<string, string[]>();
  private ngram = new Map<string, Map<string, number>>();
  private ngramKeys = 0;
  private bytesNow = 0;
  private memo = new Map<string, { v: number; value: unknown }>();

  constructor(private readonly opts: { maxBytes: number; mode?: 'project' | 'file' }) {}

  get mode(): 'project' | 'file' { return this.opts.mode ?? 'project'; }
  get bytes(): number { return this.bytesNow + this.ngramKeys * 110; }
  get fileCount(): number { return this.extras.size + this.xaml.size; }
  has(path: string): boolean { return this.extras.has(key(path)); }

  /** Returns false when over budget (the caller stops scanning) or nothing changed. */
  setCs(path: string, text: string, stamp?: string, opts: { ngram?: boolean } = {}): boolean {
    if (this.disposed) return false;
    const k = key(path);
    if (this.mode === 'file') for (const other of [...this.extras.keys()]) if (other !== k) this.removeCs(other);
    const isNew = !this.extras.has(k);
    if (isNew && this.mode === 'project' && this.bytes > this.opts.maxBytes) { this.state = 'capped'; return false; }
    const changed = this.cs.setFile(path, text, stamp ?? fnv1a(text));
    if (!changed && !isNew) return false;
    const ex = extractExtras(text, { tokens: opts.ngram !== false });
    const old = this.extras.get(k);
    if (old) this.bytesNow -= old.bytes;
    const bytes = ex.bodies.reduce((n, b) => n + b.body.length * 2 + 200, 300);
    this.extras.set(k, { ...ex, bytes, tokens: [] });
    this.bytesNow += bytes;
    if (opts.ngram !== false && this.bytes < this.opts.maxBytes) this.addNgram(ex.tokens);
    this.refreshNames(k, path);
    this.version++;
    if (this.state === 'empty') this.state = 'building';
    return true;
  }
  setXaml(path: string, text: string): void {
    if (this.disposed) return;
    this.xaml.set(key(path), extractXaml(path, text));
    this.version++;
  }
  private removeCs(k: string): void {
    const old = this.extras.get(k);
    if (old) this.bytesNow -= old.bytes;
    this.extras.delete(k);
    for (const n of this.fileNames.get(k) ?? []) { const c = (this.names.get(n) ?? 1) - 1; if (c <= 0) this.names.delete(n); else this.names.set(n, c); }
    this.fileNames.delete(k);
  }
  remove(path: string): void {
    const k = key(path);
    this.removeCs(k);
    this.xaml.delete(k);
    this.cs.removeFile(path);
    this.version++;
  }
  markReady(): void { if (!this.disposed && this.state !== 'capped') this.state = 'ready'; }

  private refreshNames(k: string, path: string): void {
    for (const n of this.fileNames.get(k) ?? []) { const c = (this.names.get(n) ?? 1) - 1; if (c <= 0) this.names.delete(n); else this.names.set(n, c); }
    const list: string[] = [];
    for (const t of this.cs.fileInfo(path)?.types ?? []) {
      list.push(t.name);
      for (const m of t.members) if (m.name) list.push(m.name);
    }
    for (const n of list) this.names.set(n, (this.names.get(n) ?? 0) + 1);
    this.fileNames.set(k, list);
  }
  /** A declared type or member name anywhere in the indexed project. */
  hasSymbol(name: string): boolean { return this.names.has(name); }

  // ── n-gram ──
  private addNgram(tokens: string[]): void {
    const cap = Math.max(2000, Math.floor(this.opts.maxBytes / 110 / 2));
    for (let i = NGRAM_ORDER; i < tokens.length; i++) {
      const next = tokens[i];
      const k = ngramKey(tokens, i);
      let m = this.ngram.get(k);
      if (!m) { if (this.ngramKeys >= cap) continue; m = new Map(); this.ngram.set(k, m); this.ngramKeys++; }
      m.set(next, (m.get(next) ?? 0) + 1);
    }
  }
  ngramNext(ctx: string[]): Map<string, number> | undefined { return ctx.length < NGRAM_ORDER ? undefined : this.ngram.get(ctx.slice(-NGRAM_ORDER).map((t) => t.trim()).join('\u0001')); }

  // ── queries ──
  private cached<T>(name: string, f: () => T): T {
    const m = this.memo.get(name);
    if (m && m.v === this.version) return m.value as T;
    const value = f();
    this.memo.set(name, { v: this.version, value });
    return value;
  }
  typeNamed(simple: string): TypeInfo[] { return this.cs.typesByName(simple.replace(/<.*$/, '').replace(/^.*\./, '')); }
  bodies(): MethodBody[] { return [...this.extras.values()].flatMap((e) => e.bodies); }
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

  stats(): { files: number; xaml: number; types: number; bytes: number; ngramKeys: number; state: IndexState } {
    return { files: this.extras.size, xaml: this.xaml.size, types: this.cs.stats().types, bytes: this.bytes, ngramKeys: this.ngramKeys, state: this.state };
  }

  /** Releases everything (the object is unusable afterwards). */
  dispose(): void {
    this.disposed = true;
    this.cs.clear();
    this.extras.clear();
    this.xaml.clear();
    this.names.clear();
    this.fileNames.clear();
    this.ngram.clear();
    this.memo.clear();
    this.ngramKeys = 0;
    this.bytesNow = 0;
    this.state = 'empty';
  }
}

export function ngramKey(tokens: string[], i: number): string {
  let k = '';
  for (let j = i - NGRAM_ORDER; j < i; j++) k += (j > i - NGRAM_ORDER ? '\u0001' : '') + tokens[j].trim();
  return k;
}

import { argText, extName, resolveBinding, type BindingResolution } from '../xaml/project/core/dataContext';
import { btLabel, listMembers, walkPath, type MemberEntry } from '../xaml/project/core/bindingPath';
import { DEFAULT_PROJECT_SETTINGS, type ProjEnv, type WpfProject } from '../xaml/project/core/project';
import { forEachMarkup, type MarkupRef } from '../xaml/project/core/markupWalk';
import { nameOf } from '../xaml/project/xutil';
import type { WpfRuntime } from '../xaml/project/runtime/service';
import type { BindingKind } from './parser';
import type { StaticFinding, StaticLocation } from './store';

/**
 * Static analysis of the XAML bindings: finds the problems WPF would only report at run time (`System.Windows.Data Error: 40 …`)
 * without running anything. It reuses the XAML project service (the same binding resolution as the editor diagnostics), so it
 * never claims anything when the DataContext or a type on the path is unknown/open.
 *
 * Reported: a binding path that does not exist on the DataContext; `Command` bindings whose command is missing, is a method
 * (not an ICommand) or has a type that cannot be a command; `ElementName` that matches no x:Name in the file.
 */

export interface ScanOptions {
  maxFiles: number;
  /** Stops when it returns true (a newer scan was requested). */
  cancelled(): boolean;
}

export interface ScanResult {
  findings: StaticFinding[];
  files: number;
  /** Projects whose index is complete / all projects. */
  ready: number;
  total: number;
  truncated: boolean;
}

const MAX_FINDINGS = 4000;
const yieldNow = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function lineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
    line++;
    last = i;
  }
  return { line, column: offset - last };
}

function snippetAt(text: string, offset: number): string {
  const ls = text.lastIndexOf('\n', offset - 1) + 1;
  const le = text.indexOf('\n', offset);
  return text.slice(ls, le < 0 ? undefined : le).trim().slice(0, 160);
}

function distance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > 3) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

const visible = (e: MemberEntry): boolean => e.access !== 'private' && e.access !== 'protected';

/** “Did you mean …” for a missing member (case differences, a missing/extra `Command` suffix, small typos). */
export function suggestMember(name: string, entries: readonly MemberEntry[], command: boolean): string | undefined {
  const low = name.toLowerCase();
  const pool = entries.filter((e) => visible(e) && (!command || e.isCommand));
  const exact = pool.find((e) => e.name.toLowerCase() === low || e.name.toLowerCase() === `${low}command` || `${e.name.toLowerCase()}command` === low);
  if (exact) return exact.name;
  let best: string | undefined;
  const allowed = name.length <= 3 ? 1 : Math.max(2, Math.floor(name.length / 3));
  let bestD = allowed + 1;
  for (const e of pool) {
    const d = distance(low, e.name.toLowerCase());
    if (d < bestD) { bestD = d; best = e.name; }
  }
  return best;
}

const simple = (t: string): string => t.replace(/<.*$/u, '').replace(/\[\].*$/u, '').split('.').pop() ?? t;
const isCommandProperty = (attr: string): boolean => /(?:^|\.)Command$/.test(attr);

interface Ctx {
  env: ProjEnv;
  names: Set<string>;
  text: string;
  file: string;
  out: StaticFinding[];
}

function push(c: Ctx, r: MarkupRef, f: Omit<StaticFinding, 'targetElement' | 'targetName' | 'targetProperty' | 'location'>): void {
  const offset = r.attr.valueRange.start;
  const location: StaticLocation = { file: c.file, ...lineCol(c.text, offset), offset, snippet: snippetAt(c.text, offset) };
  c.out.push({ ...f, targetElement: r.el.name.local, targetName: nameOf(r.el) ?? '', targetProperty: r.attr.name.local.split('.').pop() ?? r.attr.name.local, location });
}

function checkBinding(c: Ctx, r: MarkupRef): void {
  const { env } = c;
  const res: BindingResolution = resolveBinding(env, r.el, r.ext);
  const path = res.parts.path?.text ?? '';
  const command = !r.parent && isCommandProperty(r.attr.name.local);
  const dataItemType = res.src.bt ? btLabel(res.src.bt) : '';

  // ElementName that matches nothing in this file.
  const en = res.parts.elementName?.value;
  if (en && !en.nested) {
    const n = argText(env, en).text;
    if (n && !c.names.has(n)) {
      push(c, r, { kind: 'source-not-found', path, dataItemType: '', failedMember: n, onType: '', message: `ElementName '${n}' does not match any x:Name in this file, so the binding has no source.` });
      return;
    }
  }
  if (res.src.unknown || !res.walk || !res.src.bt) return;

  const w = res.walk;
  if (w.failedAt >= 0) {
    const seg = w.steps[w.failedAt].seg;
    const owner = w.failedAt === 0 ? res.src.bt : walkPath(env, res.src.bt, res.segs.slice(0, w.failedAt)).end;
    const entries = owner ? listMembers(env, owner).entries : [];
    const ownerName = owner ? btLabel(owner) : 'the previous type';
    const last = w.failedAt === res.segs.length - 1;
    const asCommand = command && last;
    const hint = suggestMember(seg.name, entries, asCommand);
    const method = asCommand ? entries.find((e) => e.kind === 'method' && e.name === seg.name.replace(/Command$/, '')) : undefined;
    const tail = hint ? ` Did you mean '${hint}'?` : method ? ` '${method.name}' is a method; expose an ICommand (for example [RelayCommand] on it generates '${method.name}Command').` : '';
    const kind: BindingKind = asCommand ? 'command-not-found' : 'path-not-found';
    push(c, r, {
      kind, path, dataItemType, failedMember: seg.name, onType: ownerName,
      message: `${asCommand ? 'Command' : 'Property'} '${seg.name}' was not found on '${ownerName}' (${res.src.note}).${tail}`,
    });
    return;
  }

  // The path resolves: a Command binding must end at an ICommand.
  if (!command || w.steps.length === 0 || w.steps.length !== res.segs.length) return;
  const entry = w.steps[w.steps.length - 1].entry;
  if (!entry || res.segs[res.segs.length - 1].index) return;
  const q = env.p.q;
  let reason: string | undefined;
  if (entry.kind === 'method') {
    reason = `'${entry.name}' is a method, not an ICommand. WPF cannot bind Command to a method — expose an ICommand property (for example [RelayCommand] on the method generates '${entry.name}Command').`;
  } else if (!entry.isCommand && w.end?.kind === 'cs') {
    const ty = w.end.ty;
    const text = entry.type || ty.text;
    if (ty.info) {
      if (!q.isOpen(ty.info) && !q.inheritsFrom(ty.info, 'ICommand')) reason = `'${entry.name}' is of type ${text}, which does not implement ICommand.`;
    } else if (ty.builtin && !['object', 'dynamic'].includes(ty.name) && !ty.builtin.bases?.includes('ICommand') && !/ICommand/.test(ty.name)) {
      reason = `'${entry.name}' is of type ${text}, not an ICommand.`;
    }
  }
  if (reason) push(c, r, { kind: 'command-invalid', path, dataItemType, failedMember: entry.name, onType: '', message: reason });
}

function scanFile(p: WpfProject, file: string, rt: WpfRuntime, out: StaticFinding[]): boolean {
  const doc = p.xamlDoc(file);
  if (!doc || !doc.text.includes('Binding')) return false;
  const env: ProjEnv = { p, path: file, doc, cat: rt.catalog, settings: DEFAULT_PROJECT_SETTINGS };
  const names = new Set<string>();
  for (const el of doc.elements) {
    const n = nameOf(el);
    if (n) names.add(n);
  }
  const c: Ctx = { env, names, text: doc.text, file, out };
  forEachMarkup(doc, (r) => {
    if (out.length >= MAX_FINDINGS || extName(r.ext) !== 'Binding') return;
    try {
      checkBinding(c, r);
    } catch {
      /* best effort: one odd binding must not stop the scan */
    }
  });
  return true;
}

export async function scanProjects(rt: WpfRuntime, opts: ScanOptions): Promise<ScanResult> {
  const findings: StaticFinding[] = [];
  const projects = rt.allProjects();
  let files = 0;
  let ready = 0;
  let truncated = false;
  let slice = performance.now();
  for (const p of projects) {
    if (!p.ready) continue;
    ready++;
    for (const file of p.xamlPaths()) {
      if (opts.cancelled()) return { findings, files, ready, total: projects.length, truncated };
      if (files >= opts.maxFiles) { truncated = true; break; }
      if (scanFile(p, file, rt, findings)) files++;
      if (performance.now() - slice > 12) { await yieldNow(); slice = performance.now(); }
    }
  }
  return { findings, files, ready, total: projects.length, truncated };
}

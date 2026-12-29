import { create } from 'zustand';
import { throttle } from '@/core/async';
import { getSetting, setSetting } from '@/features/settings/api';
import { useLayout } from '@/state/layout.store';
import { notify } from '@/state/notifications.store';
import { LineRing } from '../dotnet/taskRunner';
import { BindingErrorParser, groupKey, type BindingError, type BindingKind } from './parser';

export type BindingSeverity = 'error' | 'warning';

/** Where a group came from: a `System.Windows.Data Error` line of a running app, or the static analysis of the XAML. */
export type BindingOrigin = 'runtime' | 'static';

export interface StaticLocation {
  file: string;
  /** 1-based. */
  line: number;
  column: number;
  /** Offset of the binding attribute value in the file text. */
  offset: number;
  snippet: string;
}

/** One problem found by the XAML analysis (`staticScan.ts`). */
export interface StaticFinding {
  kind: BindingKind;
  path: string;
  /** Type of the binding source (the “ViewModel”). */
  dataItemType: string;
  targetElement: string;
  targetName: string;
  targetProperty: string;
  failedMember: string;
  onType: string;
  message: string;
  location: StaticLocation;
}

export type StaticState = 'off' | 'no-project' | 'indexing' | 'scanning' | 'done';
export interface StaticStatus {
  state: StaticState;
  /** XAML files checked by the last scan. */
  files: number;
  /** Time the last scan finished. */
  at: number;
  ms: number;
}

export interface BindingGroup {
  key: string;
  kind: BindingKind;
  number: number;
  severity: BindingSeverity;
  path: string;
  dataItemType: string;
  targetElement: string;
  targetName: string;
  targetProperty: string;
  targetPropertyType: string;
  failedMember: string;
  onType: string;
  converter: string;
  message: string;
  inner: string;
  count: number;
  first: number;
  last: number;
  /** Occurrences per session id (empty for static groups). */
  counts: Record<string, number>;
  origin: BindingOrigin;
  /** Static groups: where the binding is (capped). */
  locations: StaticLocation[];
}

export interface BindingSession {
  id: string;
  title: string;
  source: 'run' | 'debug';
  startedAt: number;
  /** Non-ignored occurrences. */
  count: number;
}

interface State {
  /** Bumped (throttled) when groups changed; the groups themselves live outside the store. */
  version: number;
  sessions: BindingSession[];
  activeSessionId?: string;
  /** Occurrences in the active session (status bar badge). */
  liveCount: number;
  /** A binding line arrived through DAP `output` events (feature detection, see docs). */
  debugForwarded: boolean;
  /** Occurrences found by the XAML analysis (not ignored). */
  staticCount: number;
  staticStatus: StaticStatus;
}

export const useBindingErrors = create<State>(() => ({ version: 0, sessions: [], liveCount: 0, debugForwarded: false, staticCount: 0, staticStatus: { state: 'off', files: 0, at: 0, ms: 0 } }));

const MAX_GROUPS = 2000;
const MAX_SESSIONS = 20;
const groups = new Map<string, BindingGroup>();
const staticGroups = new Map<string, BindingGroup>();
const MAX_LOCATIONS = 60;
const parsers = new Map<string, BindingErrorParser>();
const sessionMeta = new Map<string, BindingSession>();
const toasted = new Set<string>();
let raw = new LineRing(2000);
let flushTimer: ReturnType<typeof setTimeout> | undefined;

const ignoredSet = (): Set<string> => new Set(getSetting<string[]>('bindingErrors.ignored'));
export const isIgnored = (key: string): boolean => ignoredSet().has(key);

const publish = throttle(() => {
  const sessions = [...sessionMeta.values()].slice(-MAX_SESSIONS).map((s) => ({ ...s }));
  const active = useBindingErrors.getState().activeSessionId;
  useBindingErrors.setState((s) => ({ version: s.version + 1, sessions, liveCount: sessionMeta.get(active ?? '')?.count ?? 0, staticCount: countStatic() }));
}, 150);

function countStatic(): number {
  const ign = ignoredSet();
  let n = 0;
  for (const g of staticGroups.values()) if (!ign.has(g.key)) n += g.count;
  return n;
}

export function getRawLines(): string[] {
  return raw.linesWithNotice();
}

export function listGroups(): BindingGroup[] {
  const byKey = (a: BindingGroup, b: BindingGroup): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return [...groups.values()].sort((a, b) => b.last - a.last || byKey(a, b)).concat([...staticGroups.values()].sort(byKey));
}

export function getGroup(key: string): BindingGroup | undefined {
  return groups.get(key) ?? staticGroups.get(key);
}

/**
 * Replaces everything the XAML analysis reported. Findings are grouped like runtime errors: one row per (kind, path, element.property,
 * data item type), with every place the binding appears in `locations`.
 */
export function applyStaticFindings(findings: readonly StaticFinding[], status: StaticStatus): void {
  staticGroups.clear();
  for (const f of findings) {
    const key = `static|${f.kind}|${f.path}|${f.targetElement}.${f.targetProperty}|${f.dataItemType}`;
    let g = staticGroups.get(key);
    if (!g) {
      if (staticGroups.size >= MAX_GROUPS) continue;
      g = {
        key, kind: f.kind, number: 0, severity: 'error', path: f.path, dataItemType: f.dataItemType, targetElement: f.targetElement, targetName: f.targetName, targetProperty: f.targetProperty,
        targetPropertyType: f.targetProperty === 'Command' ? 'ICommand' : '', failedMember: f.failedMember, onType: f.onType, converter: '', message: f.message, inner: '',
        count: 0, first: status.at, last: status.at, counts: {}, origin: 'static', locations: [],
      };
      staticGroups.set(key, g);
    }
    g.count++;
    if (g.locations.length < MAX_LOCATIONS) g.locations.push(f.location);
  }
  useBindingErrors.setState({ staticStatus: status });
  publish();
}

export function setStaticStatus(status: Partial<StaticStatus>): void {
  useBindingErrors.setState((s) => ({ staticStatus: { ...s.staticStatus, ...status } }));
}

/** Drops the static findings (workspace closed / analysis switched off). */
export function clearStatic(): void {
  if (staticGroups.size === 0) return;
  staticGroups.clear();
  publish();
}

export function beginSession(id: string, title: string, source: 'run' | 'debug'): void {
  if (sessionMeta.has(id)) return;
  if (getSetting<boolean>('bindingErrors.clearOnRun')) clearAll(false, true);
  sessionMeta.set(id, { id, title, source, startedAt: Date.now(), count: 0 });
  while (sessionMeta.size > MAX_SESSIONS) {
    const oldest = sessionMeta.keys().next().value as string;
    sessionMeta.delete(oldest);
    parsers.delete(oldest);
  }
  useBindingErrors.setState({ activeSessionId: id });
  publish();
}

/** Clears the runtime errors; the static findings are cleared too unless `keepStatic` (they are re-derived from the XAML, not collected). */
export function clearAll(notifyUi = true, keepStatic = false): void {
  groups.clear();
  if (!keepStatic) staticGroups.clear();
  toasted.clear();
  raw = new LineRing(getSetting<number>('bindingErrors.bufferLines'));
  for (const s of sessionMeta.values()) s.count = 0;
  if (notifyUi) publish();
}

export function ignorePattern(key: string): void {
  const cur = getSetting<string[]>('bindingErrors.ignored');
  if (!cur.includes(key)) setSetting('bindingErrors.ignored', [...cur, key]);
  recount();
  publish();
}

export function unignorePattern(key: string): void {
  setSetting('bindingErrors.ignored', getSetting<string[]>('bindingErrors.ignored').filter((k) => k !== key));
  recount();
  publish();
}

function recount(): void {
  const ign = ignoredSet();
  for (const s of sessionMeta.values()) s.count = 0;
  for (const g of groups.values()) {
    if (ign.has(g.key)) continue;
    for (const [sid, n] of Object.entries(g.counts)) {
      const s = sessionMeta.get(sid);
      if (s) s.count += n;
    }
  }
}

function record(sessionId: string, e: BindingError): void {
  if (e.noise && !getSetting<boolean>('bindingErrors.includeVerbose')) return;
  raw.push(e.raw.replace(/\n/g, ' ⏎ '));
  const key = groupKey(e);
  const now = Date.now();
  let g = groups.get(key);
  if (!g) {
    if (groups.size >= MAX_GROUPS) {
      const oldest = listGroups().pop();
      if (oldest) groups.delete(oldest.key);
    }
    g = {
      key, kind: e.kind, number: e.number, severity: e.level === 'Warning' || e.level === 'Information' || e.level === 'Verbose' ? 'warning' : 'error',
      path: e.path ?? '', dataItemType: e.dataItemType ?? '', targetElement: e.targetElement ?? '', targetName: e.targetName ?? '', targetProperty: e.targetProperty ?? '',
      targetPropertyType: e.targetPropertyType ?? '', failedMember: e.failedMember ?? '', onType: e.onType ?? '', converter: e.converter ?? '', message: e.message, inner: e.inner ?? '',
      count: 0, first: now, last: now, counts: {}, origin: 'runtime', locations: [],
    };
    groups.set(key, g);
  }
  g.count++;
  g.last = now;
  g.counts[sessionId] = (g.counts[sessionId] ?? 0) + 1;
  if (e.converter && !g.converter) g.converter = e.converter;
  const sess = sessionMeta.get(sessionId);
  if (sess && !isIgnored(key)) {
    sess.count++;
    if (!toasted.has(sessionId)) {
      toasted.add(sessionId);
      if (getSetting<boolean>('bindingErrors.autoOpen')) useLayout.getState().showToolWindow('bindingErrors');
      else if (getSetting<boolean>('bindingErrors.toastOnFirst')) {
        notify({ kind: 'warning', title: 'WPF binding error', message: `${e.message || 'Binding failed'}${e.path ? ` (Path=${e.path})` : ''}`, timeoutMs: 6000, actions: [{ label: 'Open Binding Errors', run: () => useLayout.getState().showToolWindow('bindingErrors') }] });
      }
    }
  }
  publish();
}

function scheduleFlush(sessionId: string): void {
  clearTimeout(flushTimer);
  flushTimer = setTimeout(() => flushSession(sessionId), 300);
}

export function flushSession(sessionId: string): void {
  const p = parsers.get(sessionId);
  const e = p?.flush();
  if (e) record(sessionId, e);
}

/** Feeds one output line. Returns true while the parser waits for continuation lines. */
export function ingest(sessionId: string, line: string): boolean {
  if (!getSetting<boolean>('bindingErrors.enabled')) return false;
  let p = parsers.get(sessionId);
  if (!p) {
    p = new BindingErrorParser();
    parsers.set(sessionId, p);
    if (raw.max !== getSetting<number>('bindingErrors.bufferLines') && raw.length === 0) raw = new LineRing(getSetting<number>('bindingErrors.bufferLines'));
  }
  for (const e of p.push(line)) record(sessionId, e);
  if (p.open) scheduleFlush(sessionId);
  return p.open;
}

export function markDebugForwarded(): void {
  if (!useBindingErrors.getState().debugForwarded) useBindingErrors.setState({ debugForwarded: true });
}

export const hasSession = (id: string): boolean => sessionMeta.has(id);

import type { CsMember, TypeInfo } from '@/features/xaml/project/csindex/types';
import { isKnownValueType } from '../ghost/context';
import type { CompletionContext, Param } from '../ghost/types';

export const bare = (t: string): string => t.replace(/<.*$/, '').replace(/\?$/, '').replace(/^.*\./, '').trim();
export const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The type the caret is in, as known by the project index (prefers the declaration in the current file). */
export function ownerInfo(ctx: CompletionContext): TypeInfo | undefined {
  if (!ctx.type || !ctx.project) return undefined;
  const all = ctx.project.typeNamed(ctx.type.name);
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();
  return all.find((t) => t.parts.some((p) => norm(p.file) === norm(ctx.path))) ?? all[0];
}
export function ownerMembers(ctx: CompletionContext): { info: TypeInfo | undefined; members: CsMember[]; open: boolean } {
  const info = ownerInfo(ctx);
  if (!info || !ctx.project) return { info, members: [], open: true };
  return { info, ...ctx.project.membersOf(info) };
}

/** Reference-type parameter that can reasonably be null-checked (value types, enums, structs, optional and nullable ones are skipped). */
export function guardable(p: Param, ctx: CompletionContext): boolean {
  if (p.mod || p.defaultValue !== undefined || p.type.endsWith('?') || p.type.endsWith('*')) return false;
  const b = bare(p.type);
  if (!b || /^T[A-Z]?\w?$/.test(b) || isKnownValueType(p.type) || /^\(/.test(p.type)) return false;
  if (/^(?:int|long|short|byte|sbyte|uint|ulong|ushort|float|double|decimal|bool|char|nint|nuint)$/.test(b)) return false;
  const known = ctx.project?.typeNamed(b)[0];
  if (known && (known.kind === 'enum' || known.kind === 'struct' || known.kind === 'recordStruct' || known.kind === 'delegate')) return false;
  return true;
}

/**
 * True when `x == null` cannot behave differently from `x is null` for a parameter of this type: `object`, `string` and arrays have no
 * user-defined `==`. For any other type the answer is "not proven" — the project index does not record `operator ==`, and a type from
 * a referenced assembly is not in it at all — so the caller must not rewrite `is null` into `== null` (SC-10).
 */
export function nullCompareIsPlain(type: string): boolean {
  const t = type.trim();
  return /^(?:System\.)?(?:object|string|Object|String)$/.test(t) || /^[\w.<>,\s?]+(?:\[,*\])+$/.test(t);
}

export const isEmptyBody = (ctx: CompletionContext): boolean => !!ctx.member && ctx.member.bodyBefore.trim() === '' && ctx.text.slice(ctx.offset, ctx.member.bodyClose).trim() === '';

/** Joins lines; every line after the first gets `indent`. */
export const joinLines = (lines: string[], indent: string): string => lines.map((l, i) => (i === 0 || l === '' ? l : indent + l)).join('\n');

/** Words of an identifier: `GetCustomerById` → [Get, Customer, By, Id]; `_orderRepo` → [order, Repo]. */
export const words = (id: string): string[] => id.replace(/^_+|^m_/, '').split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|_+/).filter(Boolean);

export const upperFirst = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const lowerFirst = (s: string): string => (s ? s[0].toLowerCase() + s.slice(1) : s);

/** BCL types whose instances must be disposed. */
export const DISPOSABLE_BCL = new Set('Stream FileStream MemoryStream StreamReader StreamWriter BinaryReader BinaryWriter TextReader TextWriter StringReader StringWriter HttpClient HttpResponseMessage CancellationTokenSource Timer SemaphoreSlim ManualResetEvent ManualResetEventSlim AutoResetEvent Mutex Process SqlConnection SqlCommand DbConnection DbContext Socket TcpClient UdpClient WebClient FileSystemWatcher Bitmap Graphics Image Pen Brush Font RegistryKey'.split(' '));

/** BCL reference types that are certain without the project index (everything else must be proven by the index). */
const BCL_REFERENCE = new Set('string String object Object dynamic Uri Version Exception Type Delegate Action Func Task Lazy List Dictionary HashSet Queue Stack SortedDictionary SortedSet LinkedList IEnumerable IEnumerator ICollection IList IDictionary ISet IReadOnlyList IReadOnlyCollection IReadOnlyDictionary ObservableCollection ReadOnlyCollection StringBuilder Stream MemoryStream FileStream StreamReader StreamWriter HttpClient CancellationTokenSource Regex'.split(' '));
const PRIMITIVES = /^(?:int|long|short|byte|sbyte|uint|ulong|ushort|float|double|decimal|bool|char|nint|nuint|void)$/;

/**
 * `ref` only when the type is *proven* to be a non-nullable-by-default reference type: an array, a BCL reference type, or a
 * project type whose every declaration is a class/record/interface/delegate. Value types, nullable types, generic
 * parameters, tuples and anything the index does not know are never `ref` (so a `?? throw` is never guessed).
 */
export function isReferenceType(type: string, project: ProjectLike | null | undefined): boolean {
  const t = type.trim();
  if (!t || t.endsWith('?') || t.endsWith('*') || t.startsWith('(') || /^(?:System\.)?Nullable</.test(t)) return false;
  if (t.endsWith(']')) return true;
  const b = bare(t);
  if (!b || PRIMITIVES.test(b) || /^T[A-Z]?\w?$/.test(b) || isKnownValueType(t)) return false;
  const known = project?.typeNamed(b) ?? [];
  if (known.length) return known.every((k) => k.kind === 'class' || k.kind === 'record' || k.kind === 'interface' || k.kind === 'delegate');
  return BCL_REFERENCE.has(b);
}

/** The slice of the project index these helpers need. */
export interface ProjectLike { typeNamed(name: string): TypeInfo[] }

export type DisposeKind = 'sync' | 'async' | 'both' | 'none';
const SYNC_DISPOSABLE = /^(?:System\.)?IDisposable$/;
const ASYNC_DISPOSABLE = /^(?:System\.)?IAsyncDisposable$/;

/**
 * Which disposal contract a type has, taking inherited classes and interfaces into account. A type that is not known
 * and is not a well-known BCL disposable is `none`; BCL disposables are `sync` (every one listed has `Dispose()`).
 */
export function disposeKind(type: string, project: ProjectLike | null | undefined): DisposeKind {
  let sync = false;
  let asyncD = false;
  const seen = new Set<string>();
  const walk = (name: string, depth: number): void => {
    const b = bare(name);
    if (!b || seen.has(b) || depth > 12) return;
    seen.add(b);
    if (SYNC_DISPOSABLE.test(name.replace(/<.*$/, '').trim()) || b === 'IDisposable') { sync = true; return; }
    if (ASYNC_DISPOSABLE.test(name.replace(/<.*$/, '').trim()) || b === 'IAsyncDisposable') { asyncD = true; return; }
    if (DISPOSABLE_BCL.has(b)) { sync = true; return; }
    for (const ti of project?.typeNamed(b) ?? []) for (const base of ti.bases) walk(base, depth + 1);
  };
  walk(type, 0);
  return sync && asyncD ? 'both' : sync ? 'sync' : asyncD ? 'async' : 'none';
}

/** The declared type of a parameter, local or field of the current class, as written; `undefined` when not visible (`var`). */
export function typeOfName(ctx: CompletionContext, name: string): string | undefined {
  const p = ctx.member?.params.find((x) => x.name === name);
  if (p) return p.type;
  const body = ctx.member?.bodyBefore ?? ctx.before;
  const decl = new RegExp(`(?:^|[\\s;(])([A-Za-z_][\\w.<>?,\\[\\]]*)\\s+${escapeRe(name)}\\s*(?:=|;|in\\b)`).exec(body);
  if (decl && decl[1] !== 'var' && decl[1] !== 'return') return decl[1];
  const nw = new RegExp(`\\b${escapeRe(name)}\\s*=\\s*new\\s+([\\w.]+)`).exec(body);
  if (nw) return nw[1];
  return ownerMembers(ctx).members.find((x) => x.name === name && (x.kind === 'field' || x.kind === 'property'))?.type;
}

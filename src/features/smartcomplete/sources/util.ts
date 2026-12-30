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

export const isEmptyBody = (ctx: CompletionContext): boolean => !!ctx.member && ctx.member.bodyBefore.trim() === '' && ctx.text.slice(ctx.offset, ctx.member.bodyClose).trim() === '';

/** Joins lines; every line after the first gets `indent`. */
export const joinLines = (lines: string[], indent: string): string => lines.map((l, i) => (i === 0 || l === '' ? l : indent + l)).join('\n');

/** Words of an identifier: `GetCustomerById` → [Get, Customer, By, Id]; `_orderRepo` → [order, Repo]. */
export const words = (id: string): string[] => id.replace(/^_+|^m_/, '').split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|_+/).filter(Boolean);

export const upperFirst = (s: string): string => (s ? s[0].toUpperCase() + s.slice(1) : s);
export const lowerFirst = (s: string): string => (s ? s[0].toLowerCase() + s.slice(1) : s);

/** BCL types whose instances must be disposed. */
export const DISPOSABLE_BCL = new Set('Stream FileStream MemoryStream StreamReader StreamWriter BinaryReader BinaryWriter TextReader TextWriter StringReader StringWriter HttpClient HttpResponseMessage CancellationTokenSource Timer SemaphoreSlim ManualResetEvent ManualResetEventSlim AutoResetEvent Mutex Process SqlConnection SqlCommand DbConnection DbContext Socket TcpClient UdpClient WebClient FileSystemWatcher Bitmap Graphics Image Pen Brush Font RegistryKey'.split(' '));

import type { CaretInfo, ContextItem, ContextRequest, ContextSource } from '../types';

const MAX_HEADER = 300;

/** First line of a declaration's text, walking back from `bodyOpen` over its own lines (attributes and comments are dropped). */
export function headerBefore(text: string, bodyOpen: number): { header: string; at: number } {
  let i = bodyOpen;
  while (i > 0 && !';{}'.includes(text[i - 1])) i--;
  const raw = text.slice(i, bodyOpen);
  const lines = raw.split('\n');
  const keep: string[] = [];
  let at = i;
  let off = i;
  for (const l of lines) {
    const t = l.trim();
    if (t && !t.startsWith('//') && !t.startsWith('[') && !t.startsWith('///')) { if (!keep.length) at = off + l.search(/\S/); keep.push(t); }
    off += l.length + 1;
  }
  return { header: keep.join(' ').slice(0, MAX_HEADER), at };
}

/** Builds `CaretInfo` from layer 1's completion context (structurally typed so this file imports nothing from it). */
export interface CaretSource {
  text: string;
  type?: { name: string; kind: string; bases: string[]; bodyOpen: number };
  member?: { name: string; returnType: string; params: { type: string; name: string }[]; mods: string[]; bodyOpen: number };
}
export function caretOf(c: CaretSource, windowStart: number): CaretInfo {
  const out: CaretInfo = { windowStart };
  if (c.type && c.type.bodyOpen >= 0) { const h = headerBefore(c.text, c.type.bodyOpen); out.type = { name: c.type.name, kind: c.type.kind, bases: c.type.bases, header: h.header, headerAt: h.at }; }
  if (c.member && c.member.bodyOpen >= 0) { const h = headerBefore(c.text, c.member.bodyOpen); out.member = { name: c.member.name, returnType: c.member.returnType, params: c.member.params, mods: c.member.mods, header: h.header, headerAt: h.at }; }
  return out;
}

/**
 * The class and method signature around the caret — but only when the code window cut them off (a header that is inside the
 * window is already in the prompt). Highest priority of the extras: without it the model does not know the return type, the
 * parameters or the base class of the code it is writing.
 */
export class SignatureSource implements ContextSource {
  readonly id = 'caret.signature';
  async collect(req: ContextRequest): Promise<ContextItem[]> {
    const c = req.caret;
    if (!c) return [];
    const missing = (x: { headerAt: number; header: string } | undefined): x is { headerAt: number; header: string } => !!x && x.header !== '' && x.headerAt < c.windowStart;
    const t = missing(c.type) ? c.type : undefined;
    const m = missing(c.member) ? c.member : undefined;
    if (!t && !m) return [];
    const lines = ['// declarations around the code being completed (their start is not shown below)'];
    if (t) lines.push(t.header, '{');
    if (m) lines.push(`${t ? '    ' : ''}${m.header}`, `${t ? '    ' : ''}{`, `${t ? '        ' : '    '}// ...`);
    return [{ id: 'caret:signature', kind: 'symbol', label: 'declarations.cs', text: lines.join('\n') + '\n', priority: 0.95, trim: false }];
  }
}

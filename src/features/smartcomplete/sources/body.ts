import { tokenize } from '../csTokens';
import type { MethodBody } from '../index/extract';
import type { CompletionContext, Param, Suggestion, SuggestionSource } from '../ghost/types';
import { bare, isEmptyBody, lowerFirst, ownerMembers, upperFirst, words } from './util';

const jaccard = (a: string[], b: string[]): number => {
  const A = new Set(a.map((x) => x.toLowerCase()));
  const B = new Set(b.map((x) => x.toLowerCase()));
  let i = 0;
  for (const x of A) if (B.has(x)) i++;
  return A.size + B.size - i === 0 ? 0 : i / (A.size + B.size - i);
};
const sameRet = (a: string, b: string): boolean => a.replace(/\s+/g, '') === b.replace(/\s+/g, '');

/** Similarity of two method signatures in [0,1]. Exported for tests. */
export function similarity(cur: { name: string; returnType: string; params: Param[]; type: string }, cand: MethodBody): number {
  const name = jaccard(words(cur.name), words(cand.name));
  if (name === 0) return 0;
  const ret = sameRet(cur.returnType, cand.returnType) ? 1 : 0;
  let params = 0;
  if (cur.params.length === cand.params.length) params = cur.params.length === 0 ? 1 : cur.params.reduce((n, p, i) => n + (p.type === cand.params[i].type ? 1 : bare(p.type) === bare(cand.params[i].type) ? 0.8 : 0.3), 0) / cur.params.length;
  const sameType = cur.type === cand.type ? 1 : 0;
  return 0.45 * name + 0.2 * ret + 0.25 * params + 0.1 * sameType;
}

/** Renames in identifiers: whole ids, and sub-words with the case of the original (`customer` → `order`, `_customerRepo` → `_orderRepo`, `Customers` → `Orders`). */
function renameWord(id: string, from: string, to: string): string {
  if (id === from) return to;
  const parts = id.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?=_)|(?<=_)/);
  let changed = false;
  const out = parts.map((p) => {
    const plural = /s$/i.test(p) && p.slice(0, -1).toLowerCase() === from.toLowerCase();
    if (p.toLowerCase() !== from.toLowerCase() && !plural) return p;
    changed = true;
    const t = /^[A-Z]/.test(p) ? upperFirst(to) : lowerFirst(to);
    return plural ? `${t}s` : t;
  });
  return changed ? out.join('') : id;
}

/** Rewrites identifier tokens (never strings / comments). Returns the new text and the identifiers that were changed. */
export function substitute(body: string, pairs: [string, string][]): { text: string; changed: Map<string, string> } {
  const z = tokenize(body);
  const changed = new Map<string, string>();
  if (!z.ok) return { text: body, changed };
  let out = '';
  let pos = 0;
  for (const t of z.tokens) {
    if (t.kind !== 'id') continue;
    let id = t.text;
    for (const [from, to] of pairs) id = renameWord(id, from, to);
    if (id !== t.text) { changed.set(t.text, id); out += body.slice(pos, t.start) + id; pos = t.end; }
  }
  return { text: out + body.slice(pos), changed };
}

function reindent(body: string, indent: string): string {
  const lines = body.replace(/^\s*\n/, '').replace(/\s+$/, '').split('\n');
  const min = Math.min(...lines.filter((l) => l.trim()).map((l) => /^[ \t]*/.exec(l)?.[0].length ?? 0));
  return lines.map((l, i) => (i === 0 ? l.slice(min).trimEnd() : l.trim() ? indent + l.slice(min).trimEnd() : '')).join('\n');
}

/** A new, empty method gets the body of the most similar existing method — with names and types mapped to this method. */
export class BodySource implements SuggestionSource {
  readonly id = 'body';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    const m = ctx.member;
    if (!m || m.kind !== 'method' || m.depth !== 0 || !ctx.atStatementStart || !ctx.project || !isEmptyBody(ctx) || signal.aborted) { ctx.why?.('not-an-empty-method'); return; }
    if (m.mods.includes('abstract') || m.mods.includes('extern')) return;
    const typeName = ctx.type?.name ?? '';
    const cur = { name: m.name, returnType: m.returnType, params: m.params, type: typeName };
    const best = ctx.project.bodies()
      .filter((b) => !(b.type === typeName && b.name === m.name && b.params.length === m.params.length && b.params.every((p, i) => p.type === m.params[i].type)))
      .map((b) => ({ b, s: similarity(cur, b) }))
      .filter((x) => x.s >= 0.6)
      .sort((a, c) => c.s - a.s)
      .slice(0, 2);
    if (!best.length) ctx.why?.('no-similar-method');
    const { members, info: curInfo } = ownerMembers(ctx);
    const curNames = new Set(members.map((x) => x.name));
    for (const { b, s } of best) {
      if (signal.aborted) return;
      const pairs: [string, string][] = [];
      const cw = words(b.name);
      const nw = words(m.name);
      if (cw.length === nw.length) cw.forEach((w, i) => { if (w.toLowerCase() !== nw[i].toLowerCase()) pairs.push([w, nw[i]]); });
      b.params.forEach((p, i) => {
        const q = m.params[i];
        if (!q) return;
        if (p.name !== q.name) pairs.push([p.name, q.name]);
        if (bare(p.type) !== bare(q.type)) pairs.push([bare(p.type), bare(q.type)]);
      });
      const { text, changed } = substitute(b.body, pairs);
      // Members of the donor's type that the body uses must exist (under their new name) in this type.
      const symbols: string[] = [];
      let ok = true;
      if (b.type !== typeName) {
        const donor = ctx.project.typeNamed(b.type)[0];
        const donorNames = new Set(donor ? donor.members.map((x) => x.name) : []);
        const z = tokenize(b.body);
        for (const t of z.tokens) {
          if (t.kind !== 'id' || !donorNames.has(t.text) || b.params.some((p) => p.name === t.text)) continue;
          const next = changed.get(t.text) ?? t.text;
          if (!curNames.has(next)) { ok = false; break; }
        }
      }
      if (!ok || !curInfo && b.type !== typeName) continue;
      for (const [, to] of changed) if (!curNames.has(to) && !ctx.locals.has(to)) symbols.push(to);
      yield { text: reindent(text, ctx.indent), sourceId: this.id, pattern: 'body.similar', confidence: Math.min(0.9, 0.35 + 0.6 * s), symbols };
    }
  }
}

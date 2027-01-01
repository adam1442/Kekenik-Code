import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';

const TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[A-Za-z_]\w*|\d[\w.]*|\s+|\+=|-=|==|!=|=>|\?\?|./g;
const ID = /^[A-Za-z_]\w*$/;
const parts = (id: string): string[] => id.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?=_)|(?<=_)/);
const words = (l: string): string[] => (l.match(TOKEN) ?? []);
const lower = (a: string[]): string => a.join('').toLowerCase();

/** What differs between two names: `FirstNameBox` / `LastNameBox` → `First` → `Last`. `null` when one only extends the other. */
function difference(a: string, b: string): [string, string] | null {
  const x = parts(a);
  const y = parts(b);
  let s = 0;
  while (s < x.length && s < y.length && x[s].toLowerCase() === y[s].toLowerCase()) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e].toLowerCase() === y[y.length - 1 - e].toLowerCase()) e++;
  const from = x.slice(s, x.length - e);
  const to = y.slice(s, y.length - e);
  return from.length && to.length ? [lower(from), to.join('')] : null;
}

function rename(id: string, map: Map<string, string>): string {
  const p = parts(id);
  for (let i = 0; i < p.length; i++) {
    for (let j = p.length; j > i; j--) {
      const to = map.get(lower(p.slice(i, j)));
      if (to === undefined) continue;
      const cased = /^[A-Z]/.test(p[i]) ? to[0].toUpperCase() + to.slice(1) : to[0].toLowerCase() + to.slice(1);
      p.splice(i, j - i, cased);
      break;
    }
  }
  return p.join('');
}

interface Aligned { tail: string; substituted: number; introduced: string[] }

/** Lines `current` (what is typed) up with `previous`; the rest of `previous`, renamed the same way, is the proposal. */
export function continueLike(previous: string, current: string): Aligned | null {
  const prev = words(previous.trim());
  const cur = words(current).filter((t) => t.trim());
  if (!/[;,)]$/.test(previous.trim())) return null;
  const map = new Map<string, string>();
  let at = 0;
  let sameNames = 0;
  for (const c of cur) {
    while (at < prev.length && !prev[at].trim()) at++;
    const p = prev[at++];
    if (p === undefined) return null;
    if (p === c) { if (ID.test(c)) sameNames++; continue; }
    const str = /^"[A-Za-z_]\w*"$/;
    if (!(ID.test(p) && ID.test(c)) && !(str.test(p) && str.test(c))) return null;
    const d = difference(p.replace(/"/g, ''), c.replace(/"/g, ''));
    if (!d) continue;
    const known = map.get(d[0]);
    if (known !== undefined && known.toLowerCase() !== d[1].toLowerCase()) return null;
    map.set(d[0], d[1]);
  }
  if (!sameNames && !map.size) return null;
  let substituted = 0;
  const introduced: string[] = [];
  let inNameof = false;
  const tail = prev.slice(at).map((t, i, all) => {
    if (t === 'nameof') inNameof = true;
    else if (t === ')') inNameof = false;
    if (/^"[A-Za-z_]\w*"$/.test(t)) {
      const to = map.get(t.slice(1, -1).toLowerCase());
      if (to === undefined) return t;
      substituted++;
      return `"${to}"`;
    }
    if (!ID.test(t) || all[i - 1] === 'new') return t;
    const next = rename(t, map);
    if (next !== t) { substituted++; if (!inNameof) introduced.push(next); }
    return next;
  }).join('').trim();
  return tail ? { tail, substituted, introduced } : null;
}

/** Lines that repeat with one word changed: `_width = width;` → `_height = |height;`. */
export class LinesSource implements SuggestionSource {
  readonly id = 'lines';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    if (signal.aborted) return;
    const head = ctx.lineBefore.slice(0, ctx.lineBefore.length - ctx.partial.length).trim();
    if (!/(?:[(,]|(?:^|[^=!<>])=|\+=|-=)$/.test(head)) { ctx.why?.('not-after-assignment-or-argument'); return; }
    const after = ctx.lineAfter.trim();
    if (after !== '' && !/^\)*;?$/.test(after)) { ctx.why?.('text-after-caret'); return; }
    const above: string[] = [];
    const lines = ctx.before.slice(0, ctx.before.length - ctx.lineBefore.length).split('\n');
    for (let i = lines.length - 2; i >= 0 && above.length < 2; i--) { // the last element is the empty start of the caret line
      const l = lines[i].trim();
      if (!l) continue;
      if (l.length > 400 || /^[{}]/.test(l)) break; // a very long line is data, not a pattern
      above.push(l);
    }
    const first = above.length ? continueLike(above[0], head) : null;
    if (!first) { ctx.why?.('no-similar-line'); return; }
    const second = above.length > 1 ? continueLike(above[1], head) : null;
    const agrees = !!second && second.tail === first.tail;
    // A tail that does not depend on the changed word is only repeated when two lines already did.
    if (!first.substituted && !agrees) { ctx.why?.('one-example-only'); return; }
    let text = first.tail;
    if (after) {
      const closed = after === ')' && text.endsWith(');') ? ');' : after; // an auto-closed `)`: the `;` follows it
      if (!text.endsWith(closed)) { ctx.why?.('ending-differs'); return; }
      text = text.slice(0, -closed.length);
    }
    if (/,$/.test(head) || /=$/.test(head)) { if (!/\s$/.test(ctx.lineBefore) && !ctx.partial) text = ` ${text}`; }
    yield { text, sourceId: this.id, pattern: first.substituted ? 'lines.renamed' : 'lines.same', confidence: first.substituted ? (agrees ? 0.9 : 0.82) : 0.76, symbols: first.introduced };
  }
}

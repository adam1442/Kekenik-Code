import { describe, expect, it } from 'vitest';
import { createGate } from '../ghost/gate';
import { GhostOrchestrator } from '../ghost/orchestrator';
import { allSources, ctxAt } from './ghostHarness';
import { SCENARIOS, type Scenario } from './typingCorpus';

const norm = (s: string): string => s.replace(/\s+/g, ' ').replace(/ ?([^\p{L}\p{N}_ ]) ?/gu, '$1').trim();
/** `text` is a prefix of what the user writes, and does not stop in the middle of a word. */
export function isCorrect(want: string, text: string): boolean {
  const w = norm(want);
  const t = norm(text);
  return t.length > 0 && w.startsWith(t) && !(/[\p{L}\p{N}_]$/u.test(t) && /^[\p{L}\p{N}_]/u.test(w.slice(t.length)));
}

export async function run(s: Scenario, withProject: boolean): Promise<{ shown: string | null; correct: boolean; source?: string }> {
  const ctx = ctxAt(s.src, withProject ? s.files : {});
  const o = new GhostOrchestrator({ sources: allSources, delayMs: () => 0, gate: createGate({ candidates: null }) });
  const [top] = await o.suggest(ctx, new AbortController().signal);
  if (!top) return { shown: null, correct: false };
  return { shown: top.text, correct: isCorrect(ctx.partial + s.intended, top.text), source: top.pattern };
}

describe('typing corpus (no model)', () => {
  for (const withProject of [false, true]) {
    it(`index ${withProject ? 'on' : 'off'}`, async () => {
      let shown = 0;
      let correct = 0;
      const wrong: string[] = [];
      const rows: string[] = [];
      for (const s of SCENARIOS) {
        const r = await run(s, withProject);
        if (r.shown !== null) { shown++; if (r.correct) correct++; else wrong.push(`${s.id}: ${JSON.stringify(r.shown)}`); }
        rows.push(`${r.shown === null ? '-   ' : r.correct ? 'ok  ' : 'BAD '}${s.id} ${r.source ?? ''}`);
      }
      if (process.env.CORPUS_REPORT) console.log(`${rows.join('\n')}\nindex ${withProject ? 'on' : 'off'}: ${SCENARIOS.length} situations, shown ${shown}, correct ${correct}\n${wrong.join('\n')}`);
      expect(SCENARIOS.length).toBeGreaterThanOrEqual(40);
      // Measured on this set before the new sources: 8 shown / 8 correct (index off), 9 / 9 (index on). A ratchet, not a target.
      expect(shown).toBeGreaterThanOrEqual(withProject ? 34 : 28);
      // The one known miss: after `_left = left;`, `_right = ` proposes `right;` but this user wanted something computed.
      expect(wrong.map((w) => w.split(':')[0])).toEqual(['neg.line.swap']);
    });
  }
});

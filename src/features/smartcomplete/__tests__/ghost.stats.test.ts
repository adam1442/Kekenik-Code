import { describe, expect, it } from 'vitest';
import { BehaviorStats } from '../ghost/behavior';
import { summarizeBehavior } from '../GhostStats';

describe('ghost statistics view model', () => {
  it('sorts by impressions, reports accept rate only with enough data and the weight learning applies', () => {
    const b = new BehaviorStats();
    for (let i = 0; i < 10; i++) { b.shown('guard', 'guard.null'); if (i < 8) b.accepted('guard', 'guard.null'); else b.rejected('guard', 'guard.null'); }
    for (let i = 0; i < 3; i++) { b.shown('ngram', 'ngram.tokens'); b.rejected('ngram', 'ngram.tokens'); }
    const s = summarizeBehavior(b.snapshot());
    expect(s.sources.map((r) => r.key)).toEqual(['guard', 'ngram']);
    expect(s.sources[0].acceptRate).toBeCloseTo(0.8);
    expect(s.sources[1].acceptRate).toBeNull(); // < 5 impressions
    expect(s.sources[1].weight).toBe(1); // neutral until there is evidence
    expect(s.sources[0].weight).toBeGreaterThan(1);
    expect(s.patterns[0].key).toBe('guard.null');
  });
  it('is bounded and empty data gives empty lists', () => {
    expect(summarizeBehavior(new BehaviorStats().snapshot())).toEqual({ sources: [], patterns: [] });
    const b = new BehaviorStats();
    for (let i = 0; i < 30; i++) b.shown('s', `p.k${i}`);
    expect(summarizeBehavior(b.snapshot(), 5).patterns).toHaveLength(5);
  });
});

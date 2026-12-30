import { describe, expect, it } from 'vitest';
import { buildContext, MAX_LINE } from '../ghost/context';
import { isPostfixPending } from '../ghost/state';
import { ProjectIndex } from '../index/projectIndex';
import { analyzeCs } from '../style/analyze';
import { orchestrator } from './ghostHarness';

/**
 * Real files contain 100 000-character lines (an embedded base64 image, minified JSON in a string, a generated table). The patterns
 * that look at "the line before the caret" are unanchored at the start, so they were quadratic: 28 s per keystroke on such a line.
 * Limits are loose (CI machines are slow); before the fix these cases took 10–30 seconds each.
 */
const LIMIT_MS = 1500;
const wrap = (body: string, tail = '\n    }\n}\n'): string => `class A\n{\n    void M()\n    {\n${body}${tail}`;
const shapes: Record<string, { head: string; line: string }> = {
  'base64 literal, caret at the end': { head: '        var s = "', line: 'QUJD'.repeat(40_000) },
  'base64 literal, then a dot': { head: '        var s = "', line: `${'QUJD'.repeat(40_000)}".` },
  'one long identifier, then a dot': { head: '        ', line: `${'a'.repeat(100_000)}.` },
  'minified statements': { head: '        ', line: `${'a=b;'.repeat(30_000)}x` },
  'long member chain': { head: '        ', line: `${'a.b'.repeat(30_000)}.` },
};

describe('pathological long lines never stall the typing path', () => {
  for (const [name, { head, line }] of Object.entries(shapes)) {
    it(name, async () => {
      const text = wrap(head + line);
      const offset = text.indexOf(head + line) + (head + line).length;
      const before = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);
      const t0 = performance.now();
      isPostfixPending(before);
      const ctx = buildContext({ path: 'A.cs', text, offset });
      ctx.project = new ProjectIndex({ maxBytes: 64 * 1024 * 1024 });
      await orchestrator().suggest(ctx, new AbortController().signal);
      expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
      if (before.length > MAX_LINE) expect(ctx.inCode).toBe(false); // data, not code that is being typed: no suggestions
    });
  }

  it('the style learner and the index also cope with them', () => {
    const text = wrap(`        var s = "${'QUJD'.repeat(40_000)}";`);
    const t0 = performance.now();
    analyzeCs(text);
    new ProjectIndex({ maxBytes: 64 * 1024 * 1024 }).setCs('A.cs', text);
    expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
  });

  it('normal lines are unaffected by the length guard', () => {
    const src = 'class A\n{\n    void M()\n    {\n        var x = foo.Ba';
    const ctx = buildContext({ path: 'A.cs', text: src, offset: src.length });
    expect(ctx.inCode).toBe(true);
    expect(ctx.partial).toBe('Ba');
    expect(isPostfixPending('        var x = foo.Ba')).toBe(true);
    expect(isPostfixPending('        var x = 1.5')).toBe(false);
  });
});

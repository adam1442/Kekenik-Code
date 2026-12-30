import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// N-01: jsdom has no layout engine, so the CSS/structure that gives Monaco a non-zero height is asserted directly.
const src = (rel: string): string => readFileSync(fileURLToPath(new URL(`../../../../${rel}`, import.meta.url)), 'utf8');

/** Declarations of the rules whose selector is exactly `selector`. */
function rule(css: string, selector: string): string {
  return [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((m) => m[1].trim() === selector)
    .map((m) => m[2])
    .join(';');
}

describe('diff view layout (N-01)', () => {
  it('Local History / Recovery container is a flex column', () => {
    const body = rule(src('features/history/history.css'), '.kk-hist-diff');
    expect(body).toMatch(/display:\s*flex/);
    expect(body).toMatch(/flex-direction:\s*column/);
  });

  it('DiffView brings its own stylesheet (does not depend on DiffOverlay being loaded)', () => {
    expect(src('features/editor/ui/DiffView.tsx')).toMatch(/^import '\.\/diff\.css';/m);
  });

  it('DiffView fills a block parent and keeps a flexible Monaco host', () => {
    const css = src('features/editor/ui/diff.css');
    expect(rule(css, '.kk-diff-view')).toMatch(/(^|;)\s*height:\s*100%/);
    expect(rule(css, '.kk-diff-view')).toMatch(/flex-direction:\s*column/);
    expect(rule(css, '.kk-diff-host')).toMatch(/flex:\s*1/);
  });
});

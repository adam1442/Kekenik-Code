import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (f: string): string => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const staticImports = (src: string): string[] => src.split('\n').filter((l) => /^import\b/.test(l) && !/^import type\b/.test(l));

describe('lazy loading', () => {
  it('register.ts statically imports only light modules; heavy ones are dynamic', () => {
    const imports = staticImports(read('register.ts')).join('\n');
    for (const heavy of ['./bridge', './engine', './storage', './style/', './ranking', './csTokens']) expect(imports).not.toContain(heavy);
    expect(read('register.ts')).toContain("import('./bridge')");
    expect(read('register.ts')).toContain("import('./SmartCompletionPage')");
  });
  it('the hook module used by the LSP adapters has no imports at all', () => {
    expect(read('hook.ts').split('\n').filter((l) => /^import\b/.test(l))).toEqual([]);
  });
  it('the status widget does not pull the bridge', () => {
    expect(staticImports(read('StatusWidget.tsx')).join('\n')).not.toContain('bridge');
  });
});

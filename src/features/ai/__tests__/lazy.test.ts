import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (f: string): string => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const staticImports = (src: string): string[] => src.split('\n').filter((l) => /^import\b/.test(l) && !/^import type\b/.test(l));

describe('AI layer loads lazily', () => {
  it('register.ts (always loaded) pulls only settings definitions; the runtime is a dynamic import', () => {
    const imports = staticImports(read('register.ts')).join('\n');
    for (const heavy of ['./runtime', './registry', './router', './context', './ghostSource', 'tauriBackend', 'ModelPanel', './sources']) expect(imports).not.toContain(heavy);
    expect(read('register.ts')).toContain("import('./runtime')");
  });
  it('hook.ts (read by ghost text on every request) has no runtime imports', () => {
    expect(staticImports(read('hook.ts'))).toEqual([]);
  });
  it('the Tauri bridge is only created by the runtime, and the project-types source imports no index code', () => {
    expect(staticImports(read('sources/projectTypes.ts')).join('\n')).not.toContain('smartcomplete');
    expect(staticImports(read('providers/local/settings.ts')).join('\n')).not.toContain('tauri');
  });
});

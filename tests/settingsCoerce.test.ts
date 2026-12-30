import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { coerce, resolveSettings } from '../src/features/settings/coerce';
import { coerce as apiCoerce } from '../src/features/settings/api';
import { EDITOR_SETTING_DEFS, resolveEditorSettings } from '../src/features/editor/editorSettings';
import { LSP_SETTING_DEFS, resolveLspSettings } from '../src/features/lsp/settings';
import { CODELENS_DEFS, resolveCodeLens } from '../src/features/codelens/settings';
import { INLAY_DEFS, resolveInlay } from '../src/features/inlay/settings';

/** D-04: one validator (`features/settings/coerce.ts`) for the editor, LSP, code lens and inlay settings. */
const ROOT = path.resolve(__dirname, '..');
const GARBAGE: unknown[] = [undefined, null, NaN, Infinity, -Infinity, -1e9, 1e9, 0, 7, true, false, '', 'nope', 'on', ['x'], {}];

describe('coerce', () => {
  const num = { type: 'number', default: 5, min: 1, max: 10 } as const;
  it('clamps numbers and rejects non-finite or non-numbers', () => {
    expect(coerce(num, 0)).toBe(1);
    expect(coerce(num, 99)).toBe(10);
    expect(coerce(num, 4)).toBe(4);
    for (const v of [NaN, Infinity, '4', null, true]) expect(coerce(num, v)).toBe(5);
    expect(coerce({ type: 'number', default: 3 }, -50)).toBe(-50);
  });
  it('accepts only listed enum values, only booleans and only strings', () => {
    const en = { type: 'enum', default: 'a', enum: ['a', 'b'] } as const;
    expect(coerce(en, 'b')).toBe('b');
    expect(coerce(en, 'c')).toBe('a');
    expect(coerce(en, 1)).toBe('a');
    expect(coerce({ type: 'boolean', default: true }, 'yes')).toBe(true);
    expect(coerce({ type: 'boolean', default: true }, false)).toBe(false);
    expect(coerce({ type: 'string', default: 'd' }, 3)).toBe('d');
    expect(coerce({ type: 'string', default: 'd' }, 'فارسی')).toBe('فارسی');
    expect(coerce({ type: 'string[]', default: [] }, ['a', 1])).toEqual([]);
  });
  it('the settings registry uses the same function', () => {
    expect(apiCoerce).toBe(coerce);
  });
});

describe('every feature resolves through it', () => {
  const cases: Array<[string, readonly { key: string; type: never; default: unknown; min?: number; max?: number; enum?: readonly string[] }[], (v: Record<string, unknown>) => unknown, (d: { key: string }) => string]> = [
    ['editor', EDITOR_SETTING_DEFS as never, resolveEditorSettings, (d) => d.key.slice(7)],
    ['lsp', LSP_SETTING_DEFS as never, resolveLspSettings, (d) => (d as unknown as { field: string }).field],
    ['codelens', CODELENS_DEFS as never, resolveCodeLens, (d) => d.key.slice('codelens.'.length)],
    ['inlay', INLAY_DEFS as never, resolveInlay, (d) => d.key.slice('inlay.'.length)],
  ];
  it.each(cases)('%s: resolver == resolveSettings(defs) for every garbage value of every key', (_n, allDefs, resolve, field) => {
    // inlay also defines colour keys that are not part of `InlaySettings`
    const defs = allDefs.filter((d) => field(d) in (resolve({}) as object));
    expect(defs.length).toBeGreaterThan(5);
    for (const g of GARBAGE) {
      const values = Object.fromEntries(defs.map((d) => [d.key, g]));
      const got = resolve(values) as Record<string, unknown>;
      for (const d of defs) {
        expect(got[field(d)], `${d.key} <- ${String(g)}`).toEqual(coerce(d, g));
        // whatever comes out is valid: back through coerce it is unchanged
        expect(coerce(d, got[field(d)])).toEqual(got[field(d)]);
      }
    }
    expect(resolveSettings(defs, {}, field)).toEqual(resolve({}));
  });

  it('no feature keeps its own copy of the type switch', () => {
    const files = ['editor/editorSettings.ts', 'lsp/settings.ts', 'codelens/settings.ts', 'inlay/settings.ts', 'recovery/settings.ts'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, 'src/features', f), 'utf8');
      expect(/function coerce\s*\(/.test(src), f).toBe(false);
      expect(/case 'boolean'/.test(src), f).toBe(false);
    }
  });
});

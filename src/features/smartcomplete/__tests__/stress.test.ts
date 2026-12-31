import { describe, expect, it } from 'vitest';
import { balance, completeAt } from '@/features/ai/postprocess';
import { cleanCompletion } from '@/features/ai/fim';
import { tokenize } from '../csTokens';
import { buildContext } from '../ghost/context';
import { ProjectIndex } from '../index/projectIndex';
import { analyzeCs, analyzeXaml } from '../style/analyze';
import { applyStyle } from '../style/apply';
import { DIMS, type DimKey, type StyleValues } from '../style/model';
import { fromEditorConfig, resolveStyle } from '../style/resolve';
import { orchestrator } from './ghostHarness';

/**
 * Stress / fuzz run of everything that sees user text on the typing path or in the background. Not a feature test: it asserts only that
 * malformed input (unterminated literals, absurd nesting, huge files, random token soup) never throws and never takes long. The random
 * generator is seeded, so a failure is reproducible (`KK_FUZZ_SEED=n`, `KK_FUZZ_ROUNDS=n`).
 * Limits are loose (CI machines are slow); each case would take seconds, not milliseconds, if a regex or a scan became quadratic.
 */
const LIMIT_MS = 2500;
const ROUNDS = Number(process.env.KK_FUZZ_ROUNDS ?? 60);
const SEED = Number(process.env.KK_FUZZ_SEED ?? 20240607);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const PIECES = ['{', '}', '(', ')', '[', ']', ';', ',', '.', '=', '=>', '"', "'", '@"', '$"', '$@"', '"""', '{{', '}}', '//', '/*', '*/', '#if X', '#endif', '\n', '\r\n', '  ', '\t',
  'if', 'else', 'for', 'foreach', 'while', 'switch', 'case', 'return', 'var', 'new', 'null', 'is', 'class', 'public', 'private', 'static', 'async', 'await', 'this', 'base', 'using', 'namespace',
  'int', 'string', 'Task', 'List<int>', '_x', 'Foo', 'Bar', 'سلام', 'ü', '😀', '\\', '\\"', '""', '0x1F', '1.5e3', '$', '@', '?', '??', '?.', '<', '>', '::', '[Attr]', 'get;', 'set;', '=> throw'];
function soup(r: () => number, pieces: number): string {
  let s = '';
  for (let i = 0; i < pieces; i++) s += PIECES[Math.floor(r() * PIECES.length)] + (r() < 0.4 ? ' ' : '');
  return s;
}
const timed = <T>(f: () => T): { out: T; ms: number } => { const t0 = performance.now(); const out = f(); return { out, ms: performance.now() - t0 }; };
const STYLE_A: StyleValues = { 'brace.decl': 'nl', 'brace.control': 'nl', indent: 's4', 'null.check': 'is', 'single.body': 'braced' };
const STYLE_B: StyleValues = { 'brace.decl': 'same', 'brace.control': 'same', indent: 'tab', 'null.check': 'eq', 'single.body': 'sameLine', 'method.body': 'arrow' };

describe('stress: malformed input never throws and never stalls', () => {
  it('random token soup through the pure pipeline (seeded)', () => {
    const r = rng(SEED);
    for (let n = 0; n < ROUNDS; n++) {
      const text = soup(r, 40 + Math.floor(r() * 400));
      const { ms } = timed(() => {
        tokenize(text);
        analyzeCs(text);
        analyzeXaml(text);
        applyStyle(text, STYLE_A);
        completeAt(text);
        balance(text, '    ');
        cleanCompletion(text, { suffix: soup(r, 10), maxLines: 3 });
        new ProjectIndex({ maxBytes: 64 * 1024 * 1024 }).setCs('F.cs', text);
      });
      expect(ms, `seed ${SEED} round ${n}`).toBeLessThan(LIMIT_MS);
    }
  });

  it('random caret positions in random soup: context + all pattern sources', async () => {
    const r = rng(SEED + 1);
    const o = orchestrator();
    for (let n = 0; n < Math.max(10, Math.floor(ROUNDS / 3)); n++) {
      const text = `class A\n{\n    void M()\n    {\n${soup(r, 60 + Math.floor(r() * 200))}`;
      const offset = Math.floor(r() * (text.length + 1));
      const t0 = performance.now();
      const ctx = buildContext({ path: 'A.cs', text, offset });
      ctx.project = new ProjectIndex({ maxBytes: 64 * 1024 * 1024 });
      await o.suggest(ctx, new AbortController().signal);
      expect(performance.now() - t0, `seed ${SEED + 1} round ${n}`).toBeLessThan(LIMIT_MS);
    }
  });

  const shapes: Record<string, string> = {
    'absurd brace nesting': '{'.repeat(30_000),
    'absurd paren nesting': 'f('.repeat(30_000),
    'unterminated regular strings': '"abc\n'.repeat(20_000),
    'unterminated verbatim string': '@"' + 'a""b\n'.repeat(30_000),
    'unterminated block comment': '/*' + ' x'.repeat(60_000),
    'nested interpolation holes': '$"{'.repeat(8_000),
    'raw string quotes': '"""'.repeat(20_000),
    'angle brackets (generics vs operators)': 'a<b<c<d>>>'.repeat(10_000),
    'lone surrogates and control characters': '\ud800\udc00\udfff\u0000\u0001'.repeat(10_000),
    'nested initializers': 'new[]{'.repeat(15_000),
    'lambda chain': 'x=>'.repeat(20_000),
    'nested ifs without braces': 'if(a)'.repeat(20_000) + 'b();',
    'else-if chain': 'if(a){}else '.repeat(15_000),
    'ternary chain': 'a?b:'.repeat(20_000),
    'nested switch expressions': 'x switch{1=>'.repeat(10_000),
    'preprocessor soup': '#if A\n#else\n#endif\n#region x\n'.repeat(10_000),
  };
  for (const [name, body] of Object.entries(shapes)) {
    it(`shape: ${name}`, async () => {
      const text = `class A\n{\n    void M()\n    {\n        ${body}`;
      const { ms } = timed(() => {
        tokenize(text);
        analyzeCs(text);
        completeAt(text);
        balance(text, '    ');
        new ProjectIndex({ maxBytes: 64 * 1024 * 1024 }).setCs('A.cs', text);
      });
      expect(ms).toBeLessThan(LIMIT_MS);
      const t0 = performance.now();
      const ctx = buildContext({ path: 'A.cs', text, offset: text.length });
      ctx.project = new ProjectIndex({ maxBytes: 64 * 1024 * 1024 });
      await orchestrator().suggest(ctx, new AbortController().signal);
      expect(performance.now() - t0).toBeLessThan(LIMIT_MS);
    });
  }

  it('a 200 000-line file: the pure pieces stay bounded (the runtime itself refuses files over 256 k chars before any of this)', async () => {
    const line = '        var item = items.Where(x => x.Id > 0).ToList();\n';
    const text = `class A\n{\n    void M()\n    {\n${line.repeat(200_000)}        items.\n    }\n}\n`;
    const offset = text.indexOf('items.\n    }') + 'items.'.length;
    const t0 = performance.now();
    const ctx = buildContext({ path: 'A.cs', text, offset });
    ctx.project = new ProjectIndex({ maxBytes: 64 * 1024 * 1024 });
    await orchestrator().suggest(ctx, new AbortController().signal);
    analyzeCs(text, { maxChars: 256_000 });
    expect(performance.now() - t0).toBeLessThan(8000);
  });

  it('applyStyle is total: whatever the text, it returns a string and never loops', () => {
    const r = rng(SEED + 2);
    for (let n = 0; n < ROUNDS; n++) {
      const text = soup(r, 30 + Math.floor(r() * 120));
      for (const st of [STYLE_A, STYLE_B]) {
        const { out, ms } = timed(() => applyStyle(text, st));
        expect(typeof out).toBe('string');
        expect(ms, `seed ${SEED + 2} round ${n}`).toBeLessThan(LIMIT_MS);
      }
    }
  });

  it('hostile .editorconfig values never produce an invalid style or throw', () => {
    const r = rng(SEED + 3);
    const keys = ['indent_style', 'indent_size', 'tab_width', 'csharp_new_line_before_open_brace', 'csharp_new_line_before_else', 'csharp_new_line_before_catch',
      'csharp_space_after_keywords_in_control_flow_statements', 'csharp_space_between_parentheses', 'csharp_prefer_braces', 'csharp_style_var_when_type_is_apparent',
      'csharp_style_implicit_object_creation_when_type_is_apparent', 'csharp_style_namespace_declarations', 'csharp_style_expression_bodied_methods',
      'dotnet_naming_rule.x.severity', 'dotnet_naming_style.y.capitalization', 'dotnet_naming_symbols.z.applicable_kinds', '__proto__', 'constructor', 'سلام'];
    const vals = ['true', 'false', 'all', 'none', 'tab', 'space', '2', '4', '-5', '1e9', 'NaN', '', ' ', 'types,methods', 'control_flow_statements', 'file_scoped', 'block_scoped:warning',
      'pascal_case', 'camel_case', '\u0000', '😀', 'x'.repeat(5000), 'true:suggestion', '{}', 'null'];
    for (let n = 0; n < ROUNDS * 5; n++) {
      const raw: Record<string, string> = {};
      for (let k = 0; k < 1 + Math.floor(r() * 8); k++) raw[keys[Math.floor(r() * keys.length)]] = vals[Math.floor(r() * vals.length)];
      const ec = fromEditorConfig(raw, r() < 0.3 ? { indent_style: vals[Math.floor(r() * vals.length)], indent_size: vals[Math.floor(r() * vals.length)] } : undefined);
      const resolved = resolveStyle({ editorconfig: ec }, { defaults: true });
      for (const [dim, v] of Object.entries(resolved.values)) {
        expect((DIMS[dim as DimKey] as readonly string[]).includes(v as string), `${dim}=${String(v)} from ${JSON.stringify(raw)}`).toBe(true);
      }
    }
  });
});

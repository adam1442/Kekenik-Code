import { describe, expect, it } from 'vitest';
import { applyStyle } from '../style/apply';
import { tokenize } from '../csTokens';
import { DIMS, DIM_KEYS, type StyleValues } from '../style/model';
import { suggestControlName } from '../style/resolve';

// deterministic PRNG
function rng(seed: number): () => number { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; }; }

const SNIPPETS: string[] = [
  'void M(int a)\n{\n    if (a > 10)\n    {\n        return;\n    }\n}',
  'void M(int a)\n{\n    if (a > 10) {\n        Console.WriteLine("{ not a brace }");\n    } else {\n        Log($"x={a} {{literal}}");\n        Log(@"{\n}");\n    }\n}',
  'class A\n{\n    private int _count;\n    private static readonly List<int> s_items = new List<int>();\n    private const int MaxSize = 4;\n\n    public int Twice(int v)\n    {\n        return v * 2;\n    }\n\n    public async Task LoadAsync(string path)\n    {\n        List<string> lines = new List<string>();\n        foreach (var l in lines)\n            if (l == null)\n                continue;\n        for (int i = 0; i < 3; i++) { _count += i; }\n        try { await Task.Delay(1); } catch (Exception e) { throw; } finally { _count = 0; }\n    }\n}',
  'void M()\n{\n    while (true)\n        if (a) x(); else y();\n    var r = x switch\n    {\n        1 => "{",\n        _ => "}",\n    };\n    list.ForEach(i =>\n    {\n        Use(i);\n        Use(i + 1);\n    });\n    var o = new Foo\n    {\n        A = 1,\n        B = 2,\n    };\n}',
  'namespace N\n{\n    interface Thing\n    {\n        void F();\n    }\n}',
  'void M()\n{\n    if (a) // comment\n    {\n        x();\n    }\n    /* c */ else\n    {\n        y();\n    }\n#if DEBUG\n    if (z) { w(); }\n#endif\n}',
];

const strip = (s: string): string => tokenize(s).tokens.map((t) => t.text).join(' ');

describe('applyStyle over a corpus × random styles', () => {
  it('is idempotent, keeps code parseable and never touches literals', () => {
    const r = rng(42);
    for (let n = 0; n < 150; n++) {
      const style: StyleValues = {};
      for (const k of DIM_KEYS) if (r() < 0.5) { const opts = DIMS[k] as readonly string[]; style[k] = opts[Math.floor(r() * opts.length)]; }
      for (const src of SNIPPETS) {
        const once = applyStyle(src, style);
        const z = tokenize(once);
        expect(z.ok, `parseable\n${JSON.stringify(style)}\n${once}`).toBe(true);
        expect(applyStyle(once, style), `idempotent\n${JSON.stringify(style)}\n--- once\n${once}`).toBe(applyStyle(once, style));
        const twice = applyStyle(once, style);
        expect(twice, `idempotent\n${JSON.stringify(style)}\n--- src\n${src}\n--- once\n${once}\n--- twice\n${twice}`).toBe(once);
        // literals survive byte for byte
        for (const lit of ['"{ not a brace }"', '$"x={a} {{literal}}"', '@"{\n}"', '"{"', '"}"']) if (src.includes(lit)) expect(once).toContain(lit);
      }
    }
  });
  it('formatting-only styles never change a single token', () => {
    const r = rng(7);
    const formatting = ['brace.decl', 'brace.control', 'brace.lambda', 'brace.init', 'else.line', 'paren.control', 'paren.call', 'kw.space', 'indent', 'comma.space', 'op.space', 'blank.members'] as const;
    for (let n = 0; n < 100; n++) {
      const style: StyleValues = {};
      for (const k of formatting) if (r() < 0.7) { const opts = DIMS[k] as readonly string[]; style[k] = opts[Math.floor(r() * opts.length)]; }
      for (const src of SNIPPETS) expect(strip(applyStyle(src, style)), JSON.stringify(style)).toBe(strip(src));
    }
  });
  it('keeps braces around bodies that need them and around literal-heavy statements it unwraps correctly', () => {
    const src = 'void M()\n{\n    if (a)\n    {\n        Console.WriteLine($"{x}{{y}}");\n    }\n}';
    expect(applyStyle(src, { 'single.body': 'sameLine' })).toBe('void M()\n{\n    if (a) Console.WriteLine($"{x}{{y}}");\n}');
    expect(applyStyle('void M()\n{\n    if (a) Console.WriteLine("}");\n}', { 'single.body': 'braced', 'brace.control': 'nl' })).toBe('void M()\n{\n    if (a)\n    {\n        Console.WriteLine("}");\n    }\n}');
  });
  it('suggests XAML control names in the learned convention', () => {
    expect(suggestControlName({ 'name.xaml': 'Pascal' }, 'Button', 'save')).toBe('SaveButton');
    expect(suggestControlName({ 'name.xaml': 'camel' }, 'Button', 'save')).toBe('saveButton');
    expect(suggestControlName({ 'name.xaml': '_camel' }, 'TextBox', 'name')).toBe('_nameTextBox');
  });
});

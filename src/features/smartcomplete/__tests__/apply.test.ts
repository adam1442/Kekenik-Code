import { describe, expect, it } from 'vitest';
import { applyStyle } from '../style/apply';
import { analyzeCs } from '../style/analyze';
import type { StyleValues } from '../style/model';

const S1: StyleValues = { 'brace.decl': 'nl', 'brace.control': 'same', 'else.line': 'same', 'single.guard': 'braced', 'single.body': 'braced', 'paren.control': 'none', 'kw.space': 'space', indent: 's4' };
const S2: StyleValues = { 'brace.decl': 'nl', 'brace.control': 'nl', 'else.line': 'nl', 'single.guard': 'nextLine', 'single.body': 'nextLine', 'paren.control': 'trailing', 'kw.space': 'space', indent: 's4' };
const S3: StyleValues = { ...S2, 'single.guard': 'sameLine', 'single.body': 'sameLine' };
const NOPAREN: StyleValues = { 'single.guard': 'sameLine', 'single.body': 'sameLine' };

const A = 'void M(int a)\n{\n    if (a > 10)\n    {\n        return;\n    }\n}';
const B = 'void M(int a)\n{\n    if (a > 10 )\n        return;\n}';
const C = 'void M(int a)\n{\n    if (a > 10 ) return;\n}';
const K = 'void M(int a)\n{\n    if (a > 10) {\n        return;\n    }\n}';

describe('applyStyle: the three single-statement styles', () => {
  it('style 1 (braces, K&R)', () => {
    for (const src of [A, B, C, K]) expect(applyStyle(src, S1)).toBe(K);
  });
  it('style 2 (no braces, next line, space before ))', () => {
    for (const src of [A, B, C, K]) expect(applyStyle(src, S2)).toBe(B);
  });
  it('style 3 (no braces, same line)', () => {
    for (const src of [A, B, C, K]) expect(applyStyle(src, S3)).toBe(C);
  });
  it('is idempotent', () => {
    for (const st of [S1, S2, S3]) for (const src of [A, B, C, K]) {
      const once = applyStyle(src, st);
      expect(applyStyle(once, st)).toBe(once);
    }
  });
  it('analyzing the output detects the same style (round trip)', () => {
    const wrap = (b: string): string => `class A\n{\n${b.replace(/^/gm, '    ')}\n}\n`;
    const top = (o?: Record<string, number>): string => Object.entries(o ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
    expect(top(analyzeCs(wrap(applyStyle(A, S1)))['single.guard'])).toBe('braced');
    expect(top(analyzeCs(wrap(applyStyle(A, S2)))['single.guard'])).toBe('nextLine');
    expect(top(analyzeCs(wrap(applyStyle(A, S3)))['single.guard'])).toBe('sameLine');
    expect(top(analyzeCs(wrap(applyStyle(A, S2)))['paren.control'])).toBe('trailing');
  });
});

describe('applyStyle: safety', () => {
  it('does not touch braces inside literals / comments / directives', () => {
    const src = 'void M()\n{\n    Console.WriteLine("{");\n    var s = $"{a}{{b}}";\n    var t = @"{\n  }";\n    var c = \'{\';\n    // if (x) { y; }\n#if X\n    var raw = """\n        { if (a) { b; } }\n        """;\n#endif\n}';
    expect(applyStyle(src, S1)).toBe(src);
    expect(applyStyle(src, S2)).toBe(src);
    expect(applyStyle(src, { ...S3, indent: 'tab' })).toBe(src.replace(/^ {4}(?=\S)/gm, '\t').replace(/^ {8}(?=\{ if)/m, '        '));
  });
  it('does not remove braces when the statement is a declaration, has several statements or comments', () => {
    const decl = 'void M()\n{\n    if (a)\n    {\n        var x = 1;\n    }\n}';
    expect(applyStyle(decl, NOPAREN)).toBe(decl);
    const two = 'void M()\n{\n    if (a)\n    {\n        x();\n        y();\n    }\n}';
    expect(applyStyle(two, NOPAREN)).toBe(two);
    const cm = 'void M()\n{\n    if (a)\n    {\n        // keep\n        x();\n    }\n}';
    expect(applyStyle(cm, NOPAREN)).toBe(cm);
  });
  it('never creates a dangling else', () => {
    const src = 'void M()\n{\n    if (a)\n    {\n        if (b)\n            x();\n    }\n    else\n    {\n        y();\n    }\n}';
    const out = applyStyle(src, NOPAREN);
    expect(out).toContain('if (a)\n    {');
    expect(out).toContain('else');
    // the nested if keeps its braces around it, so `else` still binds to the outer if
    expect(out.indexOf('{')).toBeLessThan(out.indexOf('else'));
  });
  it('else / catch placement', () => {
    const src = 'void M()\n{\n    if (a)\n    {\n        x();\n        y();\n    }\n    else\n    {\n        z();\n        w();\n    }\n}';
    const kr = applyStyle(src, { 'brace.control': 'same', 'else.line': 'same' });
    expect(kr).toBe('void M()\n{\n    if (a) {\n        x();\n        y();\n    } else {\n        z();\n        w();\n    }\n}');
    expect(applyStyle(kr, { 'brace.control': 'nl', 'else.line': 'nl' })).toBe(src);
  });
  it('returns unparsable input unchanged and ignores empty styles', () => {
    expect(applyStyle('if (a { return;', S1)).toBe('if (a { return;');
    expect(applyStyle('var s = "abc', S1)).toBe('var s = "abc');
    expect(applyStyle(A, {})).toBe(A);
  });
  it('keeps CRLF', () => {
    const crlf = A.replace(/\n/g, '\r\n');
    expect(applyStyle(crlf, S2)).toBe(B.replace(/\n/g, '\r\n'));
  });
  it('handles base indent for the owner line', () => {
    const out = applyStyle('if (a) return;', S1, { baseIndent: '        ' });
    expect(out).toBe('if (a) {\n            return;\n        }');
  });
});

describe('applyStyle: other dimensions', () => {
  it('paren and keyword spacing, operators and commas', () => {
    expect(applyStyle('if(a) { Foo(1,2); x=1; }', { 'paren.control': 'both', 'paren.call': 'both', 'kw.space': 'space', 'comma.space': 'space', 'op.space': 'spaced' })).toBe('if ( a ) { Foo( 1, 2 ); x = 1; }');
    expect(applyStyle('if ( a ) { Foo( 1, 2 ); x = 1; }', { 'paren.control': 'none', 'paren.call': 'none', 'kw.space': 'none', 'comma.space': 'none', 'op.space': 'tight' })).toBe('if(a) { Foo(1,2); x=1; }');
  });
  it('is null / == null only with proof that no operand has a user-defined ==', () => {
    const proven = { nullEqualityProven: true };
    expect(applyStyle('if (a.b == null || c != null) return;', { 'null.check': 'is' }, proven)).toBe('if (a.b is null || c is not null) return;');
    expect(applyStyle('if (a.b is null || c is not null) return;', { 'null.check': 'eq' }, proven)).toBe('if (a.b == null || c != null) return;');
    expect(applyStyle('if (x + y == null) return;', { 'null.check': 'is' }, proven)).toBe('if (x + y == null) return;');
    // without proof (the generic text path) nothing changes in either direction: see styleSemantics.test.ts
    expect(applyStyle('if (a.b == null || c != null) return;', { 'null.check': 'is' })).toBe('if (a.b == null || c != null) return;');
  });
  it('var / new()', () => {
    const ex = 'void M()\n{\n    List<int> x = new List<int>();\n}';
    expect(applyStyle(ex, { 'local.var': 'var' })).toBe('void M()\n{\n    var x = new List<int>();\n}');
    expect(applyStyle(ex, { 'local.var': 'explicit', 'new.target': 'target' })).toBe('void M()\n{\n    List<int> x = new();\n}');
    expect(applyStyle('void M()\n{\n    var x = new Foo(1);\n}', { 'local.var': 'explicit', 'new.target': 'explicit' })).toBe('void M()\n{\n    Foo x = new Foo(1);\n}');
    expect(applyStyle('void M()\n{\n    IFoo x = new Foo();\n}', { 'local.var': 'var' })).toBe('void M()\n{\n    IFoo x = new Foo();\n}');
    expect(applyStyle('class A\n{\n    private List<int> _x = new List<int>();\n}', { 'new.target': 'target' })).toBe('class A\n{\n    private List<int> _x = new();\n}');
  });
  it('indent conversion keeps multi-line literals intact', () => {
    const src = 'void M()\n{\n    var s = @"a\n    b";\n    if (x)\n    {\n        y();\n    }\n}';
    expect(applyStyle(src, { indent: 's2' })).toBe('void M()\n{\n  var s = @"a\n    b";\n  if (x)\n  {\n    y();\n  }\n}');
    expect(applyStyle(src, { indent: 'tab' })).toBe('void M()\n{\n\tvar s = @"a\n    b";\n\tif (x)\n\t{\n\t\ty();\n\t}\n}');
  });
  it('expression-bodied members', () => {
    const blockM = 'class A\n{\n    public int Twice(int v)\n    {\n        return v * 2;\n    }\n}';
    const arrowM = 'class A\n{\n    public int Twice(int v) => v * 2;\n}';
    expect(applyStyle(blockM, { 'method.body': 'arrow' })).toBe(arrowM);
    expect(applyStyle(arrowM, { 'method.body': 'block', 'brace.decl': 'nl' })).toBe(blockM);
    expect(applyStyle('class A\n{\n    void F()\n    {\n        x++;\n        y++;\n    }\n}', { 'method.body': 'arrow' })).toContain('x++;');
  });
  it('blank lines between members', () => {
    const src = 'class A\n{\n    void F()\n    {\n        x();\n    }\n    void G()\n    {\n        y();\n    }\n}';
    expect(applyStyle(src, { 'blank.members': 'one' })).toBe('class A\n{\n    void F()\n    {\n        x();\n    }\n\n    void G()\n    {\n        y();\n    }\n}');
  });
  it('this. on underscore fields', () => {
    expect(applyStyle('void M() { this._x = 1; this.Name = 2; }', { 'this.use': 'no' }, { memberNameUnshadowed: () => true })).toBe('void M() { _x = 1; this.Name = 2; }');
    // without proof that nothing shadows the field, `this.` stays
    expect(applyStyle('void M() { this._x = 1; this.Name = 2; }', { 'this.use': 'no' })).toBe('void M() { this._x = 1; this.Name = 2; }');
  });
});

describe('applyStyle: naming', () => {
  const src = 'class A\n{\n    private int _count;\n    private static int _total;\n    private const int MaxSize = 3;\n    public int Pub;\n    void M() { _count++; this._count++; _total++; other.Count++; }\n}';
  it('renames private / static fields and constants declared in the snippet', () => {
    const out = applyStyle(src, { 'name.field': 'm_camel', 'name.static': 's_camel', 'name.const': 'UPPER' });
    expect(out).toContain('private int m_count;');
    expect(out).toContain('private static int s_total;');
    expect(out).toContain('private const int MAX_SIZE = 3;');
    expect(out).toContain('public int Pub;');
    expect(out).toContain('m_count++; this.m_count++; s_total++; other.Count++;');
    expect(applyStyle(out, { 'name.field': 'm_camel', 'name.static': 's_camel', 'name.const': 'UPPER' })).toBe(out);
    expect(applyStyle(out, { 'name.field': '_camel', 'name.static': '_camel', 'name.const': 'Pascal' })).toBe(src.replace('MaxSize', 'MaxSize'));
  });
  it('does not rename when a parameter shadows the field', () => {
    const s2 = 'class A\n{\n    private int count;\n    A(int count) { this.count = count; }\n}';
    expect(applyStyle(s2, { 'name.field': '_camel' })).toBe(s2);
  });
  it('Async suffix and interface prefix', () => {
    const t = 'class A\n{\n    public async Task Load() { await Load(); }\n}';
    expect(applyStyle(t, { 'name.async': 'yes' })).toContain('LoadAsync() { await LoadAsync(); }');
    expect(applyStyle('interface Thing { }\nclass B : Thing { }', { 'name.interface': 'yes' })).toBe('interface IThing { }\nclass B : IThing { }');
  });
});

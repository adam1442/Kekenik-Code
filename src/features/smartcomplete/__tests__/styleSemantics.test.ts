import { describe, expect, it } from 'vitest';
import { interpolationHoles } from '../csTokens';
import { applyStyle } from '../style/apply';

const NO_THIS = { 'this.use': 'no' } as const;
const CAMEL = { 'name.field': '_camel' } as const;

describe('SC-08: dropping `this.` never changes the assignment target', () => {
  const cases: [string, string][] = [
    ['parameter', 'class A { private int _value; void Set(int _value) { this._value = _value; } }'],
    ['local variable', 'class A { private int _value; void M() { int _value = 1; this._value = _value; } }'],
    ['lambda parameter', 'class A { private int _value; void M() { Action<int> f = _value => this._value = _value; } }'],
    ['parenthesised lambda parameter', 'class A { private int _value; void M() { Action<int> f = (_value) => { this._value = _value; }; } }'],
    ['local function parameter', 'class A { private int _value; void M() { void L(int _value) { this._value = _value; } L(1); } }'],
    ['out variable', 'class A { private int _value; void M() { int.TryParse("1", out var _value); this._value = _value; } }'],
    ['interpolation reference', 'class A { private int _value; void M(string s) { this._value = 1; Log($"{_value}"); } }'],
  ];
  for (const [label, src] of cases) {
    it(`keeps this. — ${label} (even when the caller says the name is unshadowed)`, () => {
      expect(applyStyle(src, NO_THIS)).toBe(src);
      expect(applyStyle(src, NO_THIS, { memberNameUnshadowed: () => true })).toBe(src);
    });
  }

  it('the witness from the report still writes this._value', () => {
    const src = 'int _value;\nvoid Set(int _value)\n{\n    this._value = _value;\n}';
    expect(applyStyle(src, NO_THIS)).toContain('this._value = _value;');
  });

  it('removes this. only with proof, and only for names without any other simple-name use', () => {
    const src = 'void Reset() { this._count = 0; }';
    expect(applyStyle(src, NO_THIS)).toBe(src);
    expect(applyStyle(src, NO_THIS, { memberNameUnshadowed: () => false })).toBe(src);
    expect(applyStyle(src, NO_THIS, { memberNameUnshadowed: (n) => n === '_count' })).toBe('void Reset() { _count = 0; }');
    // a snippet that also declares the name as a simple name (even as the field itself) is left alone: it cannot be told apart from shadowing
    const declared = 'class A { private int _count; void Reset() { this._count = 0; } }';
    expect(applyStyle(declared, NO_THIS, { memberNameUnshadowed: () => true })).toBe(declared);
  });
});

describe('SC-09: renaming a declaration also renames references inside interpolation holes', () => {
  const rename = (body: string): string => applyStyle(`class A\n{\n    private int count;\n    string M() { ${body} }\n}`, CAMEL);
  it('interpolated string', () => {
    expect(rename('return $"{count}";')).toContain('return $"{_count}";');
    expect(rename('return $"{count}";')).toContain('private int _count;');
  });
  it('verbatim interpolated string, both prefix orders', () => {
    expect(rename('return $@"x {count} y";')).toContain('$@"x {_count} y";');
    expect(rename('return @$"x {count} y";')).toContain('@$"x {_count} y";');
  });
  it('raw interpolated string (single and double dollar)', () => {
    expect(rename('return $"""a {count} b""";')).toContain('$"""a {_count} b""";');
    expect(rename('return $$"""a {{count}} {count} b""";')).toContain('$$"""a {{_count}} {count} b""";');
  });
  it('format and alignment parts', () => {
    expect(rename('return $"{count:N2}";')).toContain('{_count:N2}');
    expect(rename('return $"{count,10}";')).toContain('{_count,10}');
    expect(rename('return $"{count,-10:D4}";')).toContain('{_count,-10:D4}');
    expect(rename('return $"{count:count}";')).toContain('{_count:count}'); // the format text is text
  });
  it('nested expressions and nested interpolation', () => {
    expect(rename('return $"{(count > 1 ? $"{count}x" : "none")}";')).toContain('{(_count > 1 ? $"{_count}x" : "none")}');
    expect(rename('return $"{Fmt(count, other.count)}";')).toContain('{Fmt(_count, other.count)}'); // member access of another object is not the field
    expect(rename('return $"{this.count}";')).toContain('{this._count}');
  });
  it('literal text and comments that mention the name are never changed', () => {
    const out = rename('// count is the total\n return $"count: {count} (count)"; /* count */');
    expect(out).toContain('$"count: {_count} (count)"');
    expect(out).toContain('// count is the total');
    expect(out).toContain('/* count */');
    expect(rename('return "count";')).toContain('return "count";');
    expect(rename('return $"{{count}}";')).toContain('$"{{count}}"'); // escaped braces: literal text
  });
  it('a hole that declares names (lambda, out var, pattern) or cannot be parsed makes the rename of that name skip', () => {
    const lam = rename('return $"{Items.Select(count => count + 1)}";');
    expect(lam).toContain('private int count;');
    expect(lam).toContain('count => count + 1');
    const unparsable = applyStyle('class A\n{\n    private int count;\n    string M() { return $"{count"; }\n}', CAMEL);
    expect(unparsable).toContain('private int count;');
  });
  it('the declaration and every reference stay in agreement', () => {
    const out = rename('return $"{count}" + count;');
    expect(out).toContain('private int _count;');
    expect(out).not.toMatch(/\bcount\b(?!:)(?=[^"]*"\s*\+)/);
    expect(out).toContain('$"{_count}" + _count;');
  });
});

describe('interpolationHoles', () => {
  const holes = (t: string): string[] | null => interpolationHoles(t)?.map((h) => t.slice(h.s, h.e)) ?? null;
  it('finds the expression of each hole', () => {
    expect(holes('$"a {x} b {y,5:N1} {{z}}"')).toEqual(['x', 'y,5']);
    expect(holes('$"{(a ? "}" : "{")}"')).toEqual(['(a ? "}" : "{")']);
    expect(holes('$$"""{{a}} {b} {{ c.d }}"""')).toEqual(['a', ' c.d ']);
    expect(holes('"plain {x}"')).toEqual([]);
    expect(holes('$"{x"')).toBeNull();
  });
});

describe('SC-10: is null and == null are not exchanged without semantic proof', () => {
  const inputs = ['return x is null;', 'return x == null;', 'return x != null;', 'return x is not null;', 'return Foo<T>(x) == null;', 'dynamic d = 1; return d == null;'];
  for (const src of inputs) for (const want of ['is', 'eq'] as const) {
    it(`unchanged: ${src} with null.check=${want}`, () => { expect(applyStyle(src, { 'null.check': want })).toBe(src); });
  }
  it('the witness from the report keeps `x is null`', () => {
    expect(applyStyle('return x is null;', { 'null.check': 'eq' })).toBe('return x is null;');
  });
  it('with proof (all operands known to have no custom ==) both directions work, generic and dynamic operands are the caller\'s proof to give', () => {
    const proven = { nullEqualityProven: true };
    expect(applyStyle('return x is null;', { 'null.check': 'eq' }, proven)).toBe('return x == null;');
    expect(applyStyle('return x != null;', { 'null.check': 'is' }, proven)).toBe('return x is not null;');
  });
});

import { describe, expect, it } from 'vitest';
import { analyzeCs, analyzeXaml, isGeneratedPath } from '../style/analyze';
import { tokenize } from '../csTokens';

const top = (o: Record<string, number> | undefined): string => Object.entries(o ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';

const wrap = (body: string, brace = 'nl'): string => brace === 'nl'
  ? `class A\n{\n    void M(int a)\n    {\n${body}\n    }\n}\n`
  : `class A {\n    void M(int a) {\n${body}\n    }\n}\n`;

describe('tokenizer', () => {
  it('treats strings, comments, chars and directives as opaque', () => {
    const src = 'var a = "{ if (x) }"; // { comment\nvar b = @"{\n}"; var c = \'{\';\n#region { x\nvar d = $"{(x ? "}" : "{")}";\nvar e = """\n  { "q" }\n  """; /* { */';
    const z = tokenize(src);
    expect(z.ok).toBe(true);
    const braces = z.tokens.filter((t) => t.kind === 'punct' && (t.text === '{' || t.text === '}'));
    expect(braces).toHaveLength(0);
    expect(z.tokens.filter((t) => t.kind === 'str')).toHaveLength(4);
    expect(z.tokens.filter((t) => t.kind === 'pp')).toHaveLength(1);
  });
  it('reports unterminated literals', () => {
    expect(tokenize('var a = "abc').ok).toBe(false);
    expect(tokenize('/* open').ok).toBe(false);
  });
});

describe('style detection: single statement bodies', () => {
  it('style 1: braces, K&R', () => {
    const o = analyzeCs(wrap('        if (a > 10) {\n            return;\n        }\n        if (a > 3) {\n            return;\n        }', 'kr'));
    expect(top(o['single.guard'])).toBe('braced');
    expect(top(o['brace.control'])).toBe('same');
    expect(top(o['paren.control'])).toBe('none');
    expect(top(o['brace.decl'])).toBe('same');
    expect(top(o['indent'])).toBe('s4');
  });
  it('style 2: no braces, body on the next line, space before )', () => {
    const o = analyzeCs(wrap('        if (a > 10 )\n            return;\n        if (a > 3 )\n            return;'));
    expect(top(o['single.guard'])).toBe('nextLine');
    expect(top(o['paren.control'])).toBe('trailing');
    expect(top(o['brace.decl'])).toBe('nl');
  });
  it('style 3: no braces, same line', () => {
    const o = analyzeCs(wrap('        if (a > 10 ) return;\n        if (a > 3 ) return;'));
    expect(top(o['single.guard'])).toBe('sameLine');
    expect(top(o['paren.control'])).toBe('trailing');
  });
  it('ignores braces / keywords inside literals, comments and preprocessor lines', () => {
    const src = wrap('        // if (x) { return; }\n        var s = "if (a) { return; }";\n        var t = $"{a}";\n#if DEBUG\n        var u = @"if (a)\n{ return; }";\n#endif\n        /* if (a) {\n } */');
    const o = analyzeCs(src);
    expect(o['single.guard']).toBeUndefined();
    expect(o['single.body']).toBeUndefined();
    expect(o['brace.control']).toBeUndefined();
  });
  it('else placement, tabs and blank lines', () => {
    const src = 'class A\n{\n\tvoid M()\n\t{\n\t\tif (x)\n\t\t{\n\t\t\tA();\n\t\t\tB();\n\t\t}\n\t\telse\n\t\t{\n\t\t\tC();\n\t\t\tD();\n\t\t}\n\t}\n\n\tvoid N()\n\t{\n\t}\n\n\tvoid O()\n\t{\n\t}\n}\n';
    const o = analyzeCs(src);
    expect(top(o['else.line'])).toBe('nl');
    expect(top(o['indent'])).toBe('tab');
    expect(top(o['blank.members'])).toBe('one');
  });
});

describe('style detection: misc dimensions', () => {
  const src = `namespace Demo;
public interface IThing { }
public class Foo
{
    private readonly List<int> _items = new();
    private static int s_count;
    private const int MaxSize = 4;
    public Foo(int count) { _items.Add(count); }
    public async Task<int> LoadAsync(CancellationToken token)
    {
        var x = new Bar();
        Bar y = new Bar();
        if (x is null) return 0;
        var text = $"a{x}b";
        return _items.Count;
    }
    public int Twice(int v) => v * 2;
}
`;
  const o = analyzeCs(src);
  it('namespace, naming and misc', () => {
    expect(top(o['ns.style'])).toBe('file');
    expect(top(o['name.field'])).toBe('_camel');
    expect(top(o['name.static'])).toBe('s_camel');
    expect(top(o['name.const'])).toBe('Pascal');
    expect(top(o['name.async'])).toBe('yes');
    expect(top(o['name.interface'])).toBe('yes');
    expect(top(o['new.target'])).toBeTruthy();
    expect(top(o['null.check'])).toBe('is');
    expect(top(o['str.build'])).toBe('interp');
    expect(top(o['name.param'])).toBe('camel');
    expect(o['method.body']?.arrow).toBe(1);
    expect(o['method.body']?.block).toBeGreaterThan(0);
    expect(o['this.use']?.no).toBeGreaterThan(0);
  });
  it('m_ fields and plain fields', () => {
    expect(top(analyzeCs('class A { private int m_count; private string m_name; }')['name.field'])).toBe('m_camel');
    expect(top(analyzeCs('class A { private int count; int name; }')['name.field'])).toBe('camel');
  });
  it('xaml names', () => {
    const x = '<Window xmlns:x="x"><!-- <Button x:Name="Ghost"/> --><Button x:Name="SaveButton"/><TextBox Name="nameBox" Text="x:Name=&quot;Fake&quot;"/></Window>';
    const o2 = analyzeXaml(x);
    expect(o2['name.xaml']).toEqual({ Pascal: 1, camel: 1 });
  });
  it('skips generated files', () => {
    expect(isGeneratedPath('C:/p/obj/Debug/a.cs')).toBe(true);
    expect(isGeneratedPath('C:/p/bin/x.cs')).toBe(true);
    expect(isGeneratedPath('C:/p/Foo.g.cs')).toBe(true);
    expect(isGeneratedPath('C:/p/Foo.cs', '// <auto-generated>')).toBe(true);
    expect(isGeneratedPath('C:/p/Foo.cs', 'class A {}')).toBe(false);
  });
  it('discounts suggested lines', () => {
    const body = wrap('        if (a > 10 ) return;');
    const full = analyzeCs(body)['single.guard']?.sameLine ?? 0;
    const disc = analyzeCs(body, { discount: (l) => l.startsWith('if') })['single.guard']?.sameLine ?? 0;
    expect(full).toBe(1);
    expect(disc).toBeCloseTo(0.2);
  });
});

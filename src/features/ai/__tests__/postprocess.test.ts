import { describe, expect, it } from 'vitest';
import { ProjectIndex } from '@/features/smartcomplete/index/projectIndex';
import { balance, completeAt, unknownMember } from '../postprocess';

describe('completeAt (where streaming stops)', () => {
  it('waits while a statement or a block is open', () => {
    expect(completeAt('return a +')).toBe(-1);
    expect(completeAt('foo(a,\n    b')).toBe(-1);
    expect(completeAt('if (x)\n{\n    y();')).toBe(-1);
    expect(completeAt('x = 1;')).toBe(-1); // nothing follows yet: it may still be `x = 1;` + more, but also the end of the stream
  });
  it('stops after the first complete statement once more text follows', () => {
    const raw = 'x = 1;\ny = 2;\nz = 3;';
    expect(raw.slice(0, completeAt(raw))).toBe('x = 1;');
  });
  it('stops after a whole block, but not between } and else/catch', () => {
    const raw = 'if (a)\n{\n    b();\n}\nelse\n{\n    c();\n}\nd();';
    expect(raw.slice(0, completeAt(raw))).toBe('if (a)\n{\n    b();\n}\nelse\n{\n    c();\n}');
    expect(completeAt('try\n{\n    a();\n}\ncatch (Exception e)')).toBe(-1);
  });
  it('braces and semicolons inside strings and comments do not count', () => {
    expect(completeAt('var s = "}; {";\nnext')).toBe('var s = "}; {";'.length);
    expect(completeAt('foo(); // }\nbar')).toBeGreaterThan(0);
    expect(completeAt('var t = $"{x};";')).toBe(-1);
  });
  it('a } that closes the caller\'s block ends the answer before its line', () => {
    const raw = 'return 1;\n    }\n}';
    expect(raw.slice(0, completeAt(raw))).toBe('return 1;');
  });
});

describe('balance', () => {
  it('leaves balanced text alone', () => {
    const t = 'if (a)\n        {\n            b();\n        }';
    expect(balance(t, '        ')).toBe(t);
  });
  it('closes blocks the model opened but did not finish, at the opening line\'s indentation', () => {
    expect(balance('foreach (var x in xs)\n        {\n            Use(x);', '        ')).toBe('foreach (var x in xs)\n        {\n            Use(x);\n        }');
    expect(balance('if (a) {\n            b();', '        ')).toBe('if (a) {\n            b();\n        }');
  });
  it('cuts a } that belongs to the caller', () => {
    expect(balance('return 1;\n    }', '        ')).toBe('return 1;');
    expect(balance('}', '')).toBe('');
  });
  it('cuts back a half-written call instead of inserting it', () => {
    expect(balance('a();\n            Foo(b,', '            ')).toBe('a();');
    expect(balance('Foo(b,', '')).toBe('');
  });
  it('refuses runaway nesting', () => {
    expect(balance('{ { { { {', '')).toBe('');
  });
  it('is not fooled by braces in literals', () => {
    expect(balance('var s = "{";', '')).toBe('var s = "{";');
    expect(balance("var c = '}';", '')).toBe("var c = '}';");
  });
});

describe('unknownMember (only what can be verified)', () => {
  const idx = (): ProjectIndex => {
    const i = new ProjectIndex({ maxBytes: 8 << 20 });
    i.setCs('A.cs', 'namespace N { public class Settings { public int Width { get; set; } public static string Load() => ""; public class Nested { } } public class Plain : External.Base { public int P; } }');
    i.setCs('B.cs', 'namespace N { public class Same { public void M() { } } }');
    i.setCs('C.cs', 'namespace M { public class Same { } }');
    return i;
  };
  it('rejects a member that does not exist on a fully known project type', () => {
    expect(unknownMember({ text: 'Settings.Hight = 3;', index: idx() })).toBe('Hight');
    expect(unknownMember({ text: 'var w = this.Missing;', enclosingType: 'Settings', index: idx() })).toBe('Missing');
  });
  it('accepts real members, object members and nested types', () => {
    expect(unknownMember({ text: 'Settings.Load();', index: idx() })).toBeNull();
    expect(unknownMember({ text: 'this.Width = 1;', enclosingType: 'Settings', index: idx() })).toBeNull();
    expect(unknownMember({ text: 'this.ToString();', enclosingType: 'Settings', index: idx() })).toBeNull();
    expect(unknownMember({ text: 'new Settings.Nested();', index: idx() })).toBeNull();
  });
  it('does not judge what it cannot see: open bases, unknown or ambiguous types, locals, chains', () => {
    expect(unknownMember({ text: 'Plain.Anything();', index: idx() })).toBeNull(); // base class is outside the project
    expect(unknownMember({ text: 'Unknown.Foo();', index: idx() })).toBeNull();
    expect(unknownMember({ text: 'Same.Whatever();', index: idx() })).toBeNull();
    expect(unknownMember({ text: 'x.Hight = 1;', index: idx() })).toBeNull();
    expect(unknownMember({ text: 'a.Settings.Hight = 1;', index: idx() })).toBeNull();
    expect(unknownMember({ text: 'Settings.Hight = 1;', index: null })).toBeNull();
  });
  it('uses Roslyn\'s member list for the dot at the caret when the host has it', () => {
    const members = new Set(['Add', 'Count']);
    expect(unknownMember({ text: 'Ad(item);', afterDot: true, roslynMembersAtCaret: members, index: null })).toBe('Ad');
    expect(unknownMember({ text: 'Add(item);', afterDot: true, roslynMembersAtCaret: members, index: null })).toBeNull();
    expect(unknownMember({ text: 'Ad(item);', afterDot: true, roslynMembersAtCaret: null, index: null })).toBeNull();
    expect(unknownMember({ text: 'Ad(item);', afterDot: false, roslynMembersAtCaret: members, index: null })).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { isTypeNameExpression } from './typeExpr';

const FILE = `using System;
using System.IO;
namespace Demo;
public class Helper { public static int Add(int a, int b) => a + b; }
public class Vm { public string Path { get; set; } = ""; List<int> items = new(); }
`;

describe('isTypeNameExpression', () => {
  it('treats well-known static types, keywords and namespaces as types', () => {
    for (const e of ['Console', 'Math', 'string', 'System.IO.Path', 'System', 'System.IO', 'System.Console']) expect(isTypeNameExpression(e, FILE, FILE.length)).toBe(true);
  });
  it('treats classes declared in the file as types', () => {
    expect(isTypeNameExpression('Helper', FILE, FILE.length)).toBe(true);
  });
  it('keeps values (variables, properties, calls) postfix-capable', () => {
    for (const e of ['items', 'Path', 'x.Count', 'GetName()', 'list.Where(x => x > 1)', '"text"', '42']) expect(isTypeNameExpression(e, FILE, FILE.length)).toBe(false);
  });
});

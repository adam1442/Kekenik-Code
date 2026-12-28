import { describe, expect, it } from 'vitest';
import { inLineCommentOrString, isMemberAccessPrefix } from './memberAccess';

describe('isMemberAccessPrefix', () => {
  it('is true after a member access operator', () => {
    for (const p of ['Console.', '  var x = Console.', 'a?.', 'global::System.', 'p->', 'Console. ']) expect(isMemberAccessPrefix(p)).toBe(true);
  });
  it('is false for plain statement positions and ranges', () => {
    for (const p of ['', '    ', 'var x = ', 'foo(', 'x[1..', 'return ']) expect(isMemberAccessPrefix(p)).toBe(false);
  });
});

describe('inLineCommentOrString', () => {
  it('detects line comments, open strings and open block comments', () => {
    expect(inLineCommentOrString('// todo ')).toBe(true);
    expect(inLineCommentOrString('var s = "abc ')).toBe(true);
    expect(inLineCommentOrString("var c = '")).toBe(true);
    expect(inLineCommentOrString('/* open ')).toBe(true);
    expect(inLineCommentOrString('var s = @"a ""b"" ')).toBe(true);
  });
  it('is false after closed strings / comments and in plain code', () => {
    expect(inLineCommentOrString('var s = "abc"; ')).toBe(false);
    expect(inLineCommentOrString('var s = "a\\"b"; ')).toBe(false);
    expect(inLineCommentOrString('/* c */ ')).toBe(false);
    expect(inLineCommentOrString('foo(1, 2); ')).toBe(false);
  });
});

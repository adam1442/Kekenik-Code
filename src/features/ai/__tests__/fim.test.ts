import { describe, expect, it } from 'vitest';
import { cleanCompletion, limitLines, trimToSuffix, windowAround } from '../fim';

describe('trimToSuffix', () => {
  it('cuts a model that runs on into the text after the caret (DeepSeek-style, no end token)', () => {
    expect(trimToSuffix('a + b;\n}\n\npublic int Subtract(int a', '\n}\n')).toBe('a + b;');
  });
  it('cuts when two suffix lines are repeated', () => {
    const suffix = '    }\n}\n';
    expect(trimToSuffix('x = 1;\n    }\n}\n\nclass B', suffix)).toBe('x = 1;');
  });
  it('keeps a legitimately generated closing brace (braces opened by the completion are closed first)', () => {
    expect(trimToSuffix('if (x)\n{\n    y();\n}', '}\n')).toBe('if (x)\n{\n    y();\n}');
  });
  it('does nothing without a suffix or when nothing repeats', () => {
    expect(trimToSuffix('abc\ndef', '')).toBe('abc\ndef');
    expect(trimToSuffix('abc\ndef', '\n}\n')).toBe('abc\ndef');
  });
});

describe('cleanCompletion', () => {
  it('removes special tokens, trailing whitespace and limits lines', () => {
    expect(cleanCompletion('foo();   \nbar();<|endoftext|>\nbaz();\nqux();', { suffix: '', maxLines: 3 })).toBe('foo();\nbar();\nbaz();');
  });
  it('returns an empty string for blank output or a pure repeat of the next line', () => {
    expect(cleanCompletion('  \n ', { suffix: '', maxLines: 5 })).toBe('');
    expect(cleanCompletion('return x;', { suffix: 'return x;\n}', maxLines: 5 })).toBe('');
  });
  it('normalizes CRLF', () => {
    expect(cleanCompletion('a\r\nb', { suffix: '', maxLines: 5 })).toBe('a\nb');
  });
});

describe('windows', () => {
  it('limitLines keeps at least one line', () => {
    expect(limitLines('a\nb\nc', 0)).toBe('a');
    expect(limitLines('a\nb', 5)).toBe('a\nb');
  });
  it('windowAround cuts both sides at line boundaries and respects the budget', () => {
    const text = Array.from({ length: 200 }, (_, i) => `line ${i}`).join('\n');
    const off = text.indexOf('line 100');
    const { prefix, suffix } = windowAround(text, off, 400);
    expect(prefix.length + suffix.length).toBeLessThanOrEqual(400);
    expect(prefix.startsWith('line ')).toBe(true);
    expect(suffix.endsWith('\n')).toBe(true);
    const small = windowAround('abc', 1, 400);
    expect(small).toEqual({ prefix: 'a', suffix: 'bc' });
  });
});

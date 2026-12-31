import { describe, expect, it } from 'vitest';
import { inlineMessages, replacementOf } from '../inlineEdit';

const target = { path: 'a.cs', language: 'csharp', text: 'class A\n{\n    int x;\n}\n', startLine: 3, endLine: 3 };

describe('inline edit', () => {
  it('sends only redacted surroundings and refuses a secret selection', () => {
    const user = inlineMessages({ ...target, text: 'var apiKey = "sk-abcdefghijklmnopqrstuvwxyz";\nint a;\nint b;\n', startLine: 2, endLine: 2 }, 'rename', '')[1]!.content;
    expect(user).not.toContain('sk-abc');
    expect(() => inlineMessages({ ...target, text: 'var apiKey = "sk-abcdefghijklmnopqrstuvwxyz";', startLine: 1, endLine: 1 }, 'x', '')).toThrow(/secret/);
  });
  it('reads one code block, restores indentation and refuses broken output', () => {
    expect(replacementOf('```csharp\nint y;\n```', '    int x;')).toBe('    int y;');
    expect(() => replacementOf('int y;', 'int x;')).toThrow();
    expect(() => replacementOf('```\nint y;', 'int x;')).toThrow();
    expect(() => replacementOf('```\n\n```', 'int x;')).toThrow();
    expect(() => replacementOf('```\n«redacted»\n```', 'int x;')).toThrow();
  });
});

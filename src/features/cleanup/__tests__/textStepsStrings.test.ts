import { describe, expect, it } from 'vitest';
import { TEXT_STEPS } from '../textSteps';

const trim = TEXT_STEPS.trimWhitespace;

describe('cleanup: trim trailing whitespace keeps C# multi-line string values', () => {
  const source = 'var a = 1;  \r\nvar s = @"first  \r\nsecond";  \r\nvar r = """\r\n    raw  \r\n    """;\t\r\n';
  const expected = 'var a = 1;\r\nvar s = @"first  \r\nsecond";\r\nvar r = """\r\n    raw  \r\n    """;\r\n';

  it('leaves lines that end inside a verbatim or raw string', () => {
    expect(trim(source, 'C:/w/A.cs')).toBe(expected);
  });

  it('trims every line of other files', () => {
    expect(trim('<A x="@&quot;">  \n</A>\t\n', 'C:/w/View.xaml')).toBe('<A x="@&quot;">\n</A>\n');
  });
});

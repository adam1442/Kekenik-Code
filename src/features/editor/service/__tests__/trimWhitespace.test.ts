// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { setEditorSetting } from '../../editorSettings';
import { disposeDoc, listDocs, openDoc } from '../documents';
import { saveDoc } from '../saveService';
import { h } from './fakes';

const save = async (path: string, text: string): Promise<string> => {
  h.external(path, text);
  await openDoc(path);
  expect(await saveDoc(path)).toBe(true);
  return h.text(path);
};

beforeEach(() => setEditorSetting('trimWhitespace', true));
afterEach(() => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  h.reset();
});

describe('trim trailing whitespace on save (H-04)', () => {
  it('trims every line of a 2000-line file', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `var x${i} = "سلام";`);
    expect(await save('/w/big.cs', lines.map((l) => `${l} \t`).join('\n'))).toBe(lines.join('\n'));
  });

  it('keeps whitespace that belongs to a verbatim or raw string', async () => {
    const src = [
      'var a = @"first  ',
      '  second\t',
      '";  ',
      'var b = """  ',
      '    text   ',
      '    """;  ',
      'var c = $@"x {1 + 1}  ',
      'y";  ',
      "var q = '\"';  ",
      '// @"not a string  ',
      '/* """ */  ',
      'var d = 1;  ',
    ];
    const out = [
      'var a = @"first  ',
      '  second\t',
      '";',
      'var b = """  ',
      '    text   ',
      '    """;',
      'var c = $@"x {1 + 1}  ',
      'y";',
      "var q = '\"';",
      '// @"not a string',
      '/* """ */',
      'var d = 1;',
    ];
    expect(await save('/w/s.cs', src.join('\r\n'))).toBe(out.join('\r\n'));
  });

  it('does not mistake a verbatim string that starts with a quote for a raw string', async () => {
    const src = 'var a = @"""";  \nvar b = @"""hi""  \n  there";  \nvar c = 1;  ';
    expect(await save('/w/v.cs', src)).toBe('var a = @"""";\nvar b = @"""hi""  \n  there";\nvar c = 1;');
  });

  it('keeps the tail of a verbatim string that is still being typed', async () => {
    expect(await save('/w/u.cs', 'var a = 1;  \nvar s = @"abc  \ndef  ')).toBe('var a = 1;\nvar s = @"abc  \ndef  ');
  });

  it('trims all lines of a file that is not C#', async () => {
    expect(await save('/w/a.txt', '@"a  \nb"  ')).toBe('@"a\nb"');
  });
});

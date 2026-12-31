import { describe, expect, it } from 'vitest';
import { findLocations, formatRef, mentionAt, parseRefs } from '../parse';

const short = (s: string) => parseRefs(s).map(({ start: _s, end: _e, ...r }) => r);

describe('reference parser', () => {
  it('reads every kind', () => {
    expect(short('#selection #errors #solution #git-diff #terminal #file #folder:Views #symbol:MainViewModel.Save').map((r) => [r.kind, r.arg])).toEqual([
      ['selection', undefined], ['errors', undefined], ['solution', undefined], ['git-diff', undefined], ['terminal', undefined],
      ['file', undefined], ['folder', 'Views'], ['symbol', 'MainViewModel.Save'],
    ]);
  });
  it('reads line ranges, bare and after #file', () => {
    expect(short('ببین Main.cs:42 و Views/Main.xaml:30-10.')).toEqual([
      { kind: 'file', arg: 'Main.cs', line: 42 }, { kind: 'file', arg: 'Views/Main.xaml', line: 10, endLine: 30 },
    ]);
    expect(short('#file:src\\A.cs:3-5,')).toEqual([{ kind: 'file', arg: 'src\\A.cs', line: 3, endLine: 5 }]);
    expect(short('C:\\Work\\App\\A.cs:7')).toEqual([{ kind: 'file', arg: 'C:\\Work\\App\\A.cs', line: 7 }]);
  });
  it('handles Persian paths, spaces, ZWNJ and Persian digits', () => {
    expect(short('#file:"پوشه من/کلاس نمونه.cs":۱۰-۳۰ را توضیح بده')).toEqual([{ kind: 'file', arg: 'پوشه من/کلاس نمونه.cs', line: 10, endLine: 30 }]);
    expect(short('در نمایه‌ها/می‌شود.cs:۵ خطاست')).toEqual([{ kind: 'file', arg: 'نمایه‌ها/می‌شود.cs', line: 5 }]);
    expect(short('"My Folder/Main Window.xaml":12')).toEqual([{ kind: 'file', arg: 'My Folder/Main Window.xaml', line: 12 }]);
    expect(short('#folder:ویو‌مدل‌ها؟')).toEqual([{ kind: 'folder', arg: 'ویو‌مدل‌ها' }]);
  });
  it('ignores code, C# directives, headings and ordinary text', () => {
    expect(parseRefs('```\n#errors Main.cs:3\n```\n`#file` C#solution ##terminal #filename time 10:30')).toEqual([]);
  });
  it('round-trips the autocomplete form', () => {
    for (const path of ['src/A.cs', 'پوشه من/کلاس.cs', 'a (1).cs']) expect(short(`${formatRef('file', path)} x`)[0]!.arg).toBe(path);
  });
  it('finds the mention at the caret', () => {
    expect(mentionAt('سلام #fi', 8)).toEqual({ start: 5, query: 'fi' });
    expect(mentionAt('#file:"پوشه من/ک', 16)).toEqual({ start: 0, kind: 'file', query: 'پوشه من/ک' });
    expect(mentionAt('C#', 2)).toBeNull();
    expect(mentionAt('#errors done', 12)).toBeNull();
  });
  it('finds locations in answers', () => {
    expect(findLocations('see Foo.cs(4,7), Bar.cs:line 9 and A.xaml#L2-L8').map((l) => [l.path, l.line, l.column ?? l.endLine])).toEqual([
      ['Foo.cs', 4, 7], ['Bar.cs', 9, undefined], ['A.xaml', 2, 8],
    ]);
  });
});

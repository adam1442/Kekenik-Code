import { describe, expect, it } from 'vitest';
import { directionOf, normalizeSearch, splitTechnical, wantsHalfSpace } from '../bidi';

const technical = (s: string) => splitTechnical(s).filter((r) => r.technical).map((r) => r.text);

describe('direction of mixed Persian text', () => {
  it.each([
    ['سلام دنیا', 'rtl'],
    ['React یک کتابخانهٔ رابط کاربری است', 'rtl'],
    ['useEffect یک hook در React است', 'rtl'],
    ['Kekenik Code از Monaco و Roslyn LSP استفاده می‌کند', 'rtl'],
    ['`dotnet build` را اجرا کنید', 'rtl'],
    ['src/App.xaml.cs خطا دارد', 'rtl'],
    ['This is plain English.', 'ltr'],
    ['The word سلام means hello in Persian', 'ltr'],
    ['', 'ltr'],
    ['123 - 456', 'ltr'],
  ])('%s → %s', (text, dir) => expect(directionOf(text)).toBe(dir));
});

describe('technical runs stay left-to-right', () => {
  it('finds paths, identifiers, calls and URLs', () => {
    expect(technical('فایل src/features/App.tsx:12 و C:\\Users\\me\\a.cs را ببین.')).toEqual(['src/features/App.tsx:12', 'C:\\Users\\me\\a.cs']);
    expect(technical('متد Console.WriteLine("x") و myValue و snake_case و List<string> و C#')).toEqual(['Console.WriteLine("x")', 'myValue', 'snake_case', 'List<string>', 'C#']);
    expect(technical('به https://example.com/a?b=1 برو.')).toEqual(['https://example.com/a?b=1']);
  });
  it('keeps the text intact and leaves ordinary words alone', () => {
    const s = 'Hello world، این INotifyPropertyChanged است.';
    expect(splitTechnical(s).map((r) => r.text).join('')).toBe(s);
    expect(technical('Hello world. سلام')).toEqual([]);
  });
  it('is fast on hostile input', () => {
    const t = Date.now();
    directionOf(`${'a.'.repeat(4000)} ${'a_'.repeat(4000)} ${'/'.repeat(4000)} ${'<'.repeat(4000)} سلام`);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

it('half-space only after a Persian letter; search folds keyboard variants', () => {
  expect(wantsHalfSpace('می')).toBe(true);
  expect(wantsHalfSpace('abc')).toBe(false);
  expect(wantsHalfSpace('می ')).toBe(false);
  expect(normalizeSearch('كتابِ علي ۱۲ می‌شود')).toBe(normalizeSearch('کتاب علی 12 میشود'));
});

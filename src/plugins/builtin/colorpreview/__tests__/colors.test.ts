import { describe, expect, it } from 'vitest';
import { parseXaml } from '@/features/xaml/parser/parse';
import { findCsColors } from '../csharp';
import { findXamlColorHits } from '../xaml';

const red = { r: 255, g: 0, b: 0, a: 128 };
const one = (code: string) => {
  const hits = findCsColors(code);
  expect(hits).toHaveLength(1);
  return hits[0];
};

describe('C# colors', () => {
  it('follows the channel order of each API', () => {
    expect(one('var c = Color.FromArgb(128, 255, 0, 0);').rgba).toEqual(red);
    expect(one('using Microsoft.Maui.Graphics; var c = Color.FromRgba(255, 0, 0, 128);').rgba).toEqual(red);
    expect(one('var c = Color.FromArgb(0x80FF0000);').rgba).toEqual(red);
    expect(one('using UnityEngine; var c = new Color(1f, 0f, 0f, 0.502f);').rgba).toEqual(red);
    expect(one('var c = new SKColor(255, 0, 0, 128);').rgba).toEqual(red);
    expect(one('var c = Color.FromRgba("#FF000080");').rgba).toEqual(red);
    expect(one('var c = Color.Parse("#80FF0000");').rgba).toEqual(red);
  });
  it('writes back in the same style', () => {
    expect(one('Color.FromArgb(0xFF, 0x10, 0x20, 0x30)').write!(red)).toBe('Color.FromArgb(0x80, 0xFF, 0x00, 0x00)');
    expect(one('Color.FromRgb(1, 2, 3)').write!(red)).toBe('Color.FromArgb(128, 255, 0, 0)');
    expect(one('var b = Brushes.Blue;').write!(red)).toBe('new SolidColorBrush(Color.FromArgb(128, 255, 0, 0))');
  });
  it('ignores comments, strings, variables and own types', () => {
    expect(findCsColors('// Colors.Red\n/* Color.FromRgb(1,2,3) */ var s = "Colors.Red";')).toEqual([]);
    expect(findCsColors('Color.FromRgb(r, g, b); theme.Color.FromRgb(1,2,3); new Color(1,2,3);')).toEqual([]);
    expect(findCsColors('enum Colors { Red } var x = Colors.Red;')).toEqual([]);
  });
});

describe('XAML colors', () => {
  const xaml = `<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
  <Window.Resources>
    <Color x:Key="C">#80FF0000</Color>
    <SolidColorBrush x:Key="B" Color="{StaticResource C}"/>
  </Window.Resources>
  <Border Background="{DynamicResource B}" BorderBrush="{StaticResource B}" Tag="x"/>
</Window>`;
  it('shows literals (editable) and resolved resources (read-only)', () => {
    const hits = findXamlColorHits(parseXaml(xaml, 0), 'C:/p/MainWindow.xaml');
    expect(hits.map((h) => [xaml.slice(h.start, h.end), !!h.write])).toEqual([
      ['#80FF0000', true],
      ['{StaticResource C}', false],
      ['{DynamicResource B}', false],
      ['{StaticResource B}', false],
    ]);
    expect(hits.every((h) => h.rgba.r === 255 && h.rgba.a === 128)).toBe(true);
  });
});

describe('editor wiring', () => {
  it('bundles Monaco’s color picker (without it no swatch is ever drawn)', () => {
    const core = Object.values(import.meta.glob('/src/features/editor/monaco/core.ts', { eager: true, query: '?raw', import: 'default' }))[0];
    expect(core).toContain('colorPickerContribution.js');
  });
  it('boxes a bare #AARRGGBB string, but not a short issue number', () => {
    expect(findCsColors('var x = "#FF00AA00";')).toHaveLength(1);
    expect(findCsColors('var issue = "#123";')).toHaveLength(0);
  });
});

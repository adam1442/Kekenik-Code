import { getSetting } from '@/features/settings/api';
import type { SettingDefinition } from '@/features/settings/types';

const COLORS = ['Editor', 'XAML'];
export const COLOR_SETTINGS: SettingDefinition[] = [
  { key: 'xaml.colors.enabled', type: 'boolean', default: true, title: 'Color swatches and pickers in XAML', category: COLORS, scope: 'app', group: 'Colors', description: 'Inline swatches for #AARRGGBB literals and named colors (alpha first, as WPF reads it).' },
  { key: 'xaml.colors.csharp', type: 'boolean', default: true, title: 'Color swatches in C#', category: COLORS, scope: 'app', group: 'Colors', description: 'Also detect Color.FromRgb/FromArgb(...), "#AARRGGBB" strings and Brushes.Name in C# files.' },
];

const on = (key: string): boolean => {
  try {
    return getSetting<boolean>(key) !== false;
  } catch {
    return true;
  }
};
export const colorsEnabled = (): boolean => on('xaml.colors.enabled');
export const csharpColorsEnabled = (): boolean => on('xaml.colors.csharp');

import type { SelectOption } from '@/ui/Select';
import { BUILTIN_THEMES, DEFAULT_THEME_ID, type ThemeType } from './model';
import type { ThemeInfo } from './registry';

export const LIGHT_GROUP = 'Light themes';
export const DARK_GROUP = 'Dark themes';
export const SYSTEM_GROUP = 'System';

/** The installed themes, or the built-in ones while the themes folder has not been read yet. */
export function themeList(installed: readonly ThemeInfo[]): { id: string; name: string; type: ThemeType }[] {
  if (installed.length) return installed.map((t) => ({ id: t.id, name: t.name, type: t.type }));
  return Object.entries(BUILTIN_THEMES).map(([id, f]) => ({ id, name: f.name || id, type: f.type }));
}

/**
 * Options of the theme drop-down: two groups, light themes and dark themes (each sorted by name), optionally preceded by
 * “Sync with OS”. `only` restricts the list to one group (used by the “theme when the OS is dark / light” settings).
 */
export function themeSelectOptions(installed: readonly ThemeInfo[], opts: { system?: boolean; only?: ThemeType } = {}): SelectOption[] {
  const all = themeList(installed).sort((a, b) => a.name.localeCompare(b.name));
  const out: SelectOption[] = [];
  if (opts.system) out.push({ value: 'system', label: 'Sync with OS', group: SYSTEM_GROUP });
  const add = (type: ThemeType, group: string): void => {
    if (opts.only && opts.only !== type) return;
    for (const t of all) if (t.type === type) out.push({ value: t.id, label: t.name, group });
  };
  add('light', LIGHT_GROUP);
  add('dark', DARK_GROUP);
  return out;
}

/** Maps the stored value (a theme id, legacy `dark` / `light`, or empty) to a theme id the drop-down can show. */
export function normalizeThemeValue(v: unknown, fallback: ThemeType = 'dark'): string {
  if (v === 'system') return 'system';
  if (v === 'light') return DEFAULT_THEME_ID.light;
  if (v === 'dark' || typeof v !== 'string' || !v) return DEFAULT_THEME_ID[fallback];
  return v;
}

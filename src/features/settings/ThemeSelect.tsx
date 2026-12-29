import { useMemo, type ReactElement } from 'react';
import { Select } from '@/ui/Select';
import { normalizeThemeValue, themeSelectOptions } from '@/features/themes/options';
import { useThemes } from '@/features/themes/registry';
import { setSetting } from './api';
import { useDraft } from './draft';
import type { SettingDefinition } from './types';

/** Settings whose value is a theme id: rendered as a drop-down instead of a text box. */
export const THEME_SETTING_KEYS: ReadonlySet<string> = new Set(['appearance.theme', 'appearance.systemDarkTheme', 'appearance.systemLightTheme']);

/**
 * Theme drop-down for Settings ▸ Appearance: light themes and dark themes as two groups.
 * `appearance.theme` is applied the moment a theme is picked (the whole IDE switches immediately, no Apply needed);
 * the two “theme when the OS is dark / light” settings are staged like every other setting.
 */
export function ThemeSelect({ def }: { def: SettingDefinition }): ReactElement {
  const api = useDraft();
  const installed = useThemes((s) => s.themes);
  const only = def.key === 'appearance.systemDarkTheme' ? 'dark' : def.key === 'appearance.systemLightTheme' ? 'light' : undefined;
  const live = def.key === 'appearance.theme';
  const options = useMemo(() => themeSelectOptions(installed, { system: live, only }), [installed, live, only]);
  const value = normalizeThemeValue(api.valueOf(def.key), only ?? 'dark');
  return (
    <Select
      aria-label={def.title}
      value={value}
      placeholder="Unknown theme"
      options={options}
      onChange={(v) => {
        api.stage(def.key, v);
        if (live) setSetting(def.key, v);
      }}
    />
  );
}

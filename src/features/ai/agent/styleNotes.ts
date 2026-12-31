/** The user's `StyleProfile` (smart completion) as a few prompt lines. */
import { DIM_KEYS, DIM_TITLES, OPTION_TITLES } from '@/features/smartcomplete/style/model';
import type { ResolvedStyle } from '@/features/smartcomplete/style/resolve';

export function styleNotes(style: ResolvedStyle): string {
  const lines = DIM_KEYS.flatMap((d) => {
    const v = style.values[d];
    return v && style.from[d] !== 'default' ? [`- ${DIM_TITLES[d]}: ${OPTION_TITLES[v] ?? v}`] : [];
  });
  return lines.length ? `Write code the way this user does:\n${lines.join('\n')}` : '';
}

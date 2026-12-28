const BADGE_COLORS = ['#9B59E8', '#E8743B', '#3C8DEB', '#2FA86B', '#D6477B', '#C79A1F'];

export interface BadgeInfo { letters: string; color: string }

/** The coloured two-letter project icon: letters from the name, colour derived from it (stable per project). */
export function badgeFor(name: string): BadgeInfo {
  const letters = (name.match(/[\p{L}\p{N}]/gu)?.slice(0, 2).join('') ?? '?').toUpperCase();
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return { letters, color: BADGE_COLORS[h % BADGE_COLORS.length] };
}

/** Same icon everywhere a project is shown: toolbar widget, project dropdown, Welcome screen. */
export function ProjectBadge({ name, size = 22, badge }: { name: string; size?: number; badge?: BadgeInfo }) {
  const b = badge ?? badgeFor(name || 'KC');
  return (
    <span
      className="badge"
      aria-hidden="true"
      style={{ background: b.color, width: size, height: size, borderRadius: Math.max(4, Math.round(size * 0.27)), fontSize: Math.max(8, Math.round(size * 0.48)), flex: 'none' }}
    >
      {b.letters}
    </span>
  );
}

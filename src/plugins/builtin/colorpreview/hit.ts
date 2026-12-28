import type { Rgba } from '@/features/xaml/x3/colors/named';

export type { Rgba };

export interface Hit {
  start: number;
  end: number;
  rgba: Rgba;
  /** New source text for the picked color; absent = read-only. */
  write?: (c: Rgba) => string;
  note?: string;
}

/** Resolved color of a resource key, or null when unknown or ambiguous. */
export type Lookup = (key: string) => Rgba | null;

export const hex2 = (n: number): string => n.toString(16).toUpperCase().padStart(2, '0');

/** `#RGB[A]` / `#RRGGBB[AA]` with the alpha LAST (Unity, MAUI FromRgba). */
export function parseRgbaHex(s: string): Rgba | null {
  const m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (!m) return null;
  const x = m[1].length < 6 ? [...m[1]].map((c) => c + c).join('') : m[1];
  const p = (i: number): number => parseInt(x.slice(i, i + 2), 16);
  return { r: p(0), g: p(2), b: p(4), a: x.length === 8 ? p(6) : 255 };
}

export const formatRgbaHex = (c: Rgba): string => `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${c.a === 255 ? '' : hex2(c.a)}`;

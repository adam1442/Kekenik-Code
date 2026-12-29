import type { SettingDefinition } from './types';

/** The part of a definition that decides what a stored value means (also satisfied by the editor and LSP definitions). */
export type CoercibleDef = Pick<SettingDefinition, 'type' | 'default' | 'min' | 'max' | 'enum'>;

/**
 * The one validator for stored settings (D-04): wrong type, an enum value that is not listed, NaN/Infinity → the
 * default; numbers are clamped to `min`/`max`. Pure and import-free so low-level modules (editor, LSP, code lens,
 * inlay hints) can use it without pulling in the settings store.
 */
export function coerce(def: CoercibleDef, raw: unknown): unknown {
  if (raw === undefined) return def.default;
  switch (def.type) {
    case 'boolean':
      return typeof raw === 'boolean' ? raw : def.default;
    case 'number': {
      if (typeof raw !== 'number' || !Number.isFinite(raw)) return def.default;
      return Math.min(def.max ?? raw, Math.max(def.min ?? raw, raw));
    }
    case 'enum':
      return typeof raw === 'string' && (!def.enum || def.enum.includes(raw)) ? raw : def.default;
    case 'string[]':
      return Array.isArray(raw) && raw.every((x) => typeof x === 'string') ? raw : def.default;
    case 'custom':
      return raw;
    default:
      return typeof raw === 'string' ? raw : def.default;
  }
}

/**
 * Resolves a feature's settings object from the raw store values: `field(def)` names the property of each definition.
 * Replaces the per-feature `resolveXxx` loops.
 */
export function resolveSettings<T>(defs: readonly (CoercibleDef & { key: string })[], values: Record<string, unknown>, field: (def: CoercibleDef & { key: string }) => string): T {
  const out: Record<string, unknown> = {};
  for (const d of defs) out[field(d)] = coerce(d, values[d.key]);
  return out as T;
}

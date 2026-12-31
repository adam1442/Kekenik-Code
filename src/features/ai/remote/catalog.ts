/** Model discovery, free-model filter, ranking and ordering. Ported from rayegan `catalog.js` (MIT, see THIRD-PARTY.md). */
import type { Candidate, Catalog, Limits, ModelInfo, ProviderDef } from './types';

const safeRegex = (p: string): RegExp | null => {
  try { return new RegExp(p, 'i'); } catch { return null; } // a broken user pattern is ignored, never fatal
};

export function rankOf(id: string, ranking: string[]): number {
  return ranking.findIndex((p) => safeRegex(p)?.test(id));
}

type RawModel = { id?: unknown; isFree?: unknown; pricing?: { prompt?: unknown; completion?: unknown }; supported_parameters?: unknown; context_length?: unknown; architecture?: { output_modalities?: unknown } };

function isFree(m: RawModel & { id: string }): boolean {
  if (m.isFree === true || /[:-]free$/.test(m.id)) return true;
  const p = m.pricing;
  return !!p && Number(p.prompt) === 0 && Number(p.completion) === 0;
}

/** Parses the answer of `GET /models`, applying the provider's filters (not the ranking). Throws on a non-list. */
export function parseModels(def: ProviderDef, json: unknown, exclude: string[]): ModelInfo[] {
  const body = json as { data?: unknown; models?: unknown };
  const list = Array.isArray(json) ? json : (body?.data ?? body?.models);
  if (!Array.isArray(list)) throw new Error('the model list has an unknown format');
  const strip = def.discover?.stripPrefix;
  const skip = exclude.map(safeRegex);
  const out = new Map<string, ModelInfo>();
  for (const raw of list as (RawModel | string)[]) {
    const m = (typeof raw === 'string' ? { id: raw } : raw) as RawModel;
    if (!m || typeof m.id !== 'string' || !m.id) continue;
    if (def.discover?.freeOnly && !isFree(m as RawModel & { id: string })) continue;
    const id = strip && m.id.startsWith(strip) ? m.id.slice(strip.length) : m.id;
    // Exclude patterns are for the public catalogs; the user's own server may name its model anything.
    if (!def.custom && skip.some((r) => r?.test(id))) continue;
    const modalities = m.architecture?.output_modalities;
    if (Array.isArray(modalities) && !modalities.includes('text')) continue;
    const params = m.supported_parameters;
    out.set(id, {
      id,
      tools: Array.isArray(params) ? params.includes('tools') : undefined,
      context: typeof m.context_length === 'number' ? m.context_length : undefined,
    });
  }
  return [...out.values()];
}

export function limitsFor(def: ProviderDef, model: string): Limits {
  const base: Limits = { ...(def.limits ?? {}) };
  const special = def.modelLimits?.find((m) => safeRegex(m.match)?.test(model));
  const { match: _match, ...rest } = special ?? { match: '' };
  return { ...base, ...rest, ...capsOf(def) };
}

export const LIMIT_KEYS = ['rpm', 'rph', 'rpd', 'tpm', 'tpd'] as const;

/** The manual ceilings that are set (positive whole numbers). */
export function capsOf(def: ProviderDef): Limits {
  const out: Limits = {};
  for (const k of LIMIT_KEYS) {
    const v = def.cap?.[k];
    if (typeof v === 'number' && Number.isInteger(v) && v > 0) out[k] = v;
  }
  return out;
}

/**
 * Candidates of one provider. Public catalogs keep only models the ranking knows (a new toy model never gets to the front);
 * fixed lists, custom servers and the local model are all kept, unknown ones after the ranked ones.
 */
export function candidatesOf(def: ProviderDef, models: ModelInfo[], catalog: Catalog): Candidate[] {
  const keepAll = def.custom || !def.discover || def.id === 'local';
  const out: Candidate[] = [];
  for (const m of models) {
    const r = rankOf(m.id, catalog.ranking);
    if (r === -1 && !keepAll) continue;
    out.push({
      provider: def.id,
      model: m.id,
      // The local model is the last resort unless the user ranks it.
      rank: r !== -1 ? r : catalog.ranking.length + (def.id === 'local' ? 1 : 0),
      tools: def.tools === false ? false : m.tools,
      def,
    });
  }
  return out;
}

export function orderChain(candidates: Candidate[], providerOrder: string[], priority: string[] = []): Candidate[] {
  const at = (id: string): number => { const i = priority.indexOf(id); return i < 0 ? priority.length : i; };
  return [...candidates].sort((a, b) => at(a.provider) - at(b.provider) || a.rank - b.rank || providerOrder.indexOf(a.provider) - providerOrder.indexOf(b.provider));
}

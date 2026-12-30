/**
 * Display data of the model table that is NOT in the catalog JSON. Everything here is an ESTIMATE (the catalog only carries facts it
 * could verify: size, hash, license, FIM support). The UI labels these values "estimate" until a connection test measured the real
 * value on this PC (`measure.ts`).
 */
export interface Estimate {
  /** 1 (slowest) … 5 (fastest), relative to the other models in the table. */
  speed: number;
  /** 1 … 5, relative. */
  quality: number;
  /** What to pick it for. */
  use: string;
}

const KNOWN: Record<string, Estimate> = {
  'qwen2.5-coder-0.5b-q8_0': { speed: 5, quality: 2, use: 'Weak or old PCs; short, line-level completions' },
  'qwen2.5-coder-1.5b-q4_k_m': { speed: 3, quality: 3, use: 'Balanced default when 4 GB+ RAM is free' },
  'qwen2.5-coder-1.5b-q6_k': { speed: 2, quality: 4, use: 'Best answers of the small models; needs a faster CPU' },
  'deepseek-coder-1.3b-base-q4_k_m': { speed: 3, quality: 2, use: 'Alternative family; output may run on and is trimmed' },
  'refact-1.6b-fim-q4_k_m': { speed: 3, quality: 3, use: 'Built for fill-in-the-middle; multi-language' },
};

/** Unknown (custom or future) models: a rough guess from the file size alone. */
export function estimateFor(id: string | null, sizeBytes: number): Estimate {
  if (id && KNOWN[id]) return KNOWN[id];
  const gb = sizeBytes / (1 << 30);
  return { speed: gb < 0.7 ? 5 : gb < 1.1 ? 3 : gb < 1.8 ? 2 : 1, quality: gb < 0.7 ? 2 : gb < 1.1 ? 3 : gb < 1.8 ? 4 : 5, use: 'Custom model: speed and quality are guessed from its size' };
}

/** Approximate resident memory with `context` tokens: weights + KV cache + runtime overhead. */
export function estimateRamBytes(sizeBytes: number, context: number): number {
  return Math.round(sizeBytes * 1.1 + context * 0.03 * (1 << 20) + 150 * (1 << 20));
}

export const stars = (n: number): string => '●'.repeat(Math.max(0, Math.min(5, n))) + '○'.repeat(5 - Math.max(0, Math.min(5, n)));

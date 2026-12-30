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

/**
 * Free RAM the native start gate requires (`src-tauri/src/ai/sys.rs` `estimate_ram_bytes` / `check_ram`): weights + 1/8, 64 KiB of KV
 * cache per context token and a 200 MiB reserve. This is the number "needs about X free RAM to start" in the panel and exactly what
 * the gate compares with the free memory — kept equal by `ram_contract.json`, which both sides test. It is a *requirement
 * estimate*, not the memory the process really uses: that is only known after a connection test (`rssBytes`, "measured").
 */
export function requiredFreeRamBytes(sizeBytes: number, context: number): number {
  const model = Math.max(0, Math.floor(sizeBytes));
  return model + Math.floor(model / 8) + Math.max(0, Math.floor(context)) * 64 * 1024 + 200 * 1024 * 1024;
}

/** Kept for existing callers: the panel's RAM figure *is* the start requirement (one formula, no second opinion). */
export const estimateRamBytes = requiredFreeRamBytes;

/** `null` = fine (or free RAM unknown); otherwise a warning that is consistent with what Start will refuse. */
export function ramWarning(freeRamBytes: number | null | undefined, sizeBytes: number, context: number): string | null {
  if (freeRamBytes == null) return null;
  const need = requiredFreeRamBytes(sizeBytes, context);
  return freeRamBytes < need ? `Start would be refused: needs about ${Math.round(need / 1048576)} MB free, ${Math.round(freeRamBytes / 1048576)} MB are available` : null;
}

export const stars = (n: number): string => '●'.repeat(Math.max(0, Math.min(5, n))) + '○'.repeat(5 - Math.max(0, Math.min(5, n)));

import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AiLocalStatus, Catalog } from '../providers/local/backend';
import { ModelTable } from '../providers/local/ModelTable';
import { estimateRamBytes, ramWarning, requiredFreeRamBytes } from '../providers/local/modelInfo';

const read = <T,>(rel: string): T => JSON.parse(readFileSync(new URL(`../../../../src-tauri/src/ai/${rel}`, import.meta.url), 'utf8')) as T;
interface Row { modelBytes: number; context: number; requiredFreeBytes: number }
const rows = read<Row[]>('ram_contract.json');
const catalog = read<Catalog>('catalog.json');
const MIB = 1024 * 1024;

// ── SC-24: the figure in the panel is the figure the start gate uses ─────────────────────────────────────────────────
describe('SC-24 RAM figure of the panel vs. the native start gate', () => {
  it('the shared table (also asserted against sys.rs `estimate_ram_bytes`) equals the TypeScript formula in every row', () => {
    expect(rows.length).toBeGreaterThan(20);
    for (const r of rows) expect(requiredFreeRamBytes(r.modelBytes, r.context), `${r.modelBytes} @ ${r.context}`).toBe(r.requiredFreeBytes);
    expect(estimateRamBytes).toBe(requiredFreeRamBytes);
  });

  it('the table covers every catalog model with several contexts (change the catalog -> regenerate the table)', () => {
    for (const m of catalog.models) {
      const ctxs = rows.filter((r) => r.modelBytes === m.size).map((r) => r.context);
      expect(ctxs.length, m.id).toBeGreaterThanOrEqual(4);
      expect(ctxs).toContain(4096);
    }
  });

  it('the recommended model at context 4096: the panel shows the gate value (~1026 MiB), not the old ~830 MiB', () => {
    const need = requiredFreeRamBytes(531068128, 4096);
    expect(need).toBe(1075602300);
    expect(Math.round(need / MIB)).toBe(1026);
    expect(need).not.toBe(870310360);
  });

  it('950 MiB free: the figure used to look fine (~830 MiB) while Start was refused — now the panel warns', () => {
    const w = ramWarning(950 * MIB, 531068128, 4096);
    expect(w).toMatch(/refused/);
    expect(w).toMatch(/1026 MB/);
    expect(w).toMatch(/950 MB/);
    expect(ramWarning(1100 * MIB, 531068128, 4096)).toBeNull(); // enough free RAM: no warning
    expect(ramWarning(null, 531068128, 4096)).toBeNull(); // unknown free RAM never blocks or warns (the gate does not either)
    // the warning is exactly "free < gate" on both sides of the boundary
    expect(ramWarning(requiredFreeRamBytes(1 << 30, 4096) - 1, 1 << 30, 4096)).not.toBeNull();
    expect(ramWarning(requiredFreeRamBytes(1 << 30, 4096), 1 << 30, 4096)).toBeNull();
  });

  const table = (freeRamBytes: number | null, measured = {}) => renderToStaticMarkup(createElement(ModelTable, {
    status: { allowed: true, reason: null, platformSupported: true, dataDir: 'd', engine: { installed: true, tag: 't', dir: 'x', missing: [], sizeBytes: 1 }, models: [], server: { state: 'stopped', modelFile: null, restarts: 0, message: null, error: null, errorKind: null, logPath: null }, downloads: [], freeDiskBytes: null, freeRamBytes } as AiLocalStatus,
    catalog: { ...catalog, models: catalog.models.filter((m) => m.id === 'qwen2.5-coder-0.5b-q8_0') },
    local: [], progress: {}, speeds: {}, measured, selected: '', context: 4096, customFim: {}, busy: false,
    onDownload: () => undefined, onCancel: () => undefined, onVerify: () => undefined, onUse: () => undefined, onDelete: () => undefined, onFim: () => undefined,
  }));

  it('the table labels the figure as a start requirement estimate and warns below the gate', () => {
    const low = table(950 * MIB);
    expect(low).toContain('needs ~');
    expect(low).toContain('free');
    expect(low).toContain('estimate');
    expect(low).toContain('Start would be refused');
    const ok = table(4096 * MIB);
    expect(ok).not.toContain('Start would be refused');
  });

  it('a measured value is shown as measured (resident memory) and is never mixed up with the estimate', () => {
    const html = table(4096 * MIB, { 'qwen2.5-coder-0.5b-q8_0.gguf': { at: 1, startupMs: 1, firstTokenMs: 1, totalMs: 1, rssBytes: 700 * MIB, tokens: 1, context: 4096, threads: 0 } });
    expect(html).toContain('measured');
    expect(html).not.toContain('needs ~');
  });
});

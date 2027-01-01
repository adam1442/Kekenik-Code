/** How much one project scan may take on this machine. */
export interface ScanLimits {
  maxFiles: number;
  /** Total size (bytes) of the files that are read. */
  maxTotalBytes: number;
  /** Directories listed: stops a wrong (huge) root from being walked for ever. */
  maxDirs: number;
}
const MB = 1024 * 1024;
export const NORMAL_LIMITS: ScanLimits = { maxFiles: 4000, maxTotalBytes: 32 * MB, maxDirs: 6000 };
export const WEAK_LIMITS: ScanLimits = { maxFiles: 1500, maxTotalBytes: 10 * MB, maxDirs: 2500 };

export interface Hardware { hardwareConcurrency?: number; deviceMemory?: number }
export function scanLimits(hw: Hardware | undefined = typeof navigator === 'undefined' ? undefined : (navigator as Hardware)): ScanLimits {
  const weak = !hw || (hw.hardwareConcurrency ?? 2) <= 4 || (hw.deviceMemory ?? 8) <= 4;
  return weak ? WEAK_LIMITS : NORMAL_LIMITS;
}

/** Chromium / WebView2 only: the real JS heap of the UI thread. */
export interface HeapInfo { usedJSHeapSize: number; jsHeapSizeLimit: number }
const realHeap = (): HeapInfo | undefined => (typeof performance === 'undefined' ? undefined : (performance as unknown as { memory?: HeapInfo }).memory);

/**
 * True once the heap grew by more than `maxGrowth` since this call, or is close to the engine's limit. The numbers include
 * garbage and everything else the app allocates, so this is a safety net above the index's own estimate, not a budget.
 * Without `performance.memory` it never fires.
 */
export function heapGuard(maxGrowth: number, read: () => HeapInfo | undefined = realHeap): () => boolean {
  const base = read()?.usedJSHeapSize;
  return () => {
    const m = read();
    return !!m && base !== undefined && (m.usedJSHeapSize - base > maxGrowth || m.usedJSHeapSize > m.jsHeapSizeLimit * 0.7);
  };
}

/** `C:\`, `/`, a share root, or the home folder of a user: never a project, and scanning it would take for ever. */
export const isTooBroadRoot = (root: string): boolean => {
  const p = root.replace(/\\/g, '/').replace(/\/+$/, '');
  return p === '' || /^[A-Za-z]:$/.test(p) || /^\/\/[^/]+\/[^/]+$/.test(p) || /^([A-Za-z]:)?\/(Users|home)(\/[^/]+)?$/i.test(p);
};

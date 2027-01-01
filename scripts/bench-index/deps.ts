import { Worker } from 'node:worker_threads';
import path from 'node:path';
import type { BuilderDeps } from '../../src/features/smartcomplete/index/builder';
import { heapGuard, scanLimits } from '../../src/features/smartcomplete/index/limits';
import { WorkerParser, type WorkerLike } from '../../src/features/smartcomplete/index/parserClient';

/** The app's worker client and limits. `WEAK=1` uses the weak-machine limits. */
export function benchDeps(): { deps: Partial<BuilderDeps>; close(): Promise<void> } {
  const parser = new WorkerParser(() => {
    const w = new Worker(path.join(__dirname, 'node-worker.cjs'));
    const like: WorkerLike = { postMessage: (m) => w.postMessage(m), terminate: () => void w.terminate(), onmessage: null, onerror: null };
    w.on('message', (data) => like.onmessage?.({ data }));
    w.on('error', (e) => like.onerror?.(e));
    return like;
  });
  const limits = scanLimits(process.env.WEAK ? { hardwareConcurrency: 2 } : { hardwareConcurrency: 16, deviceMemory: 8 });
  const heap = () => ({ usedJSHeapSize: process.memoryUsage().heapUsed, jsHeapSizeLimit: 2 ** 32 });
  return {
    deps: { parse: (p, t) => parser.parse(p, t), limits, memoryExceeded: heapGuard(192 * 1024 * 1024, heap) },
    close: async () => { if (parser.broken) throw new Error('worker broke'); parser.release(); },
  };
}

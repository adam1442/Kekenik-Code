/** Runs the real `index.worker.ts` inside a Node worker thread. */
import { parentPort } from 'node:worker_threads';
const scope = { onmessage: null as null | ((e: { data: unknown }) => void), postMessage: (m: unknown) => parentPort!.postMessage(m) };
(globalThis as unknown as { self: typeof scope }).self = scope;
parentPort!.on('message', (data) => scope.onmessage?.({ data }));
void import('../../src/features/smartcomplete/index/index.worker');

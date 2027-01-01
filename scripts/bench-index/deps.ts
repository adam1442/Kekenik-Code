import type { BuilderDeps } from '../../src/features/smartcomplete/index/builder';
/** Extra builder dependencies of the benchmark (none: parsing in this thread). */
export function benchDeps(): { deps: Partial<BuilderDeps>; close(): Promise<void> } {
  return { deps: {}, close: async () => undefined };
}

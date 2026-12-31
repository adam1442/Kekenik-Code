import type { ChangeIo, FileOp } from '../changes';
import type { ToolHost } from '../tools';

export function memoryIo(files: Record<string, string>) {
  const applied: FileOp[][] = [];
  const io: ChangeIo = {
    read: async (p) => files[p] ?? null,
    apply: async (ops) => {
      applied.push(ops);
      for (const o of ops) { if (o.after === null) delete files[o.path]; else files[o.path] = o.after; }
    },
  };
  return { io, files, applied };
}

export function fakeHost(files: Record<string, string>, over: Partial<ToolHost> = {}): ToolHost {
  return {
    root: () => '/w',
    realPath: async (p) => (p.startsWith('link/') ? null : p),
    aiIgnore: async () => () => false,
    read: async (p) => files[p] ?? null,
    files: async () => Object.keys(files),
    search: async (q) => Object.entries(files).filter(([, t]) => t.includes(q)).map(([path, text]) => ({ path, line: 1, text })),
    symbols: async () => [],
    problems: () => [],
    run: async () => ({ code: 0, output: 'ok' }),
    ...over,
  };
}

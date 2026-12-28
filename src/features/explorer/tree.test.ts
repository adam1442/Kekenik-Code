import { describe, expect, it, vi } from 'vitest';

const files = new Set(['/w/dir/sub/a.cs']);
const fs = {
  async readDir(dir: string) {
    const out = new Map<string, unknown>();
    for (const f of files) {
      if (!f.startsWith(`${dir}/`)) continue;
      const [name, ...rest] = f.slice(dir.length + 1).split('/');
      out.set(name, { name, path: `${dir}/${name}`, kind: rest.length ? 'dir' : 'file', size: 0, mtimeMs: 0 });
    }
    return [...out.values()];
  },
};
vi.mock('@/app/services', () => ({ platformReady: Promise.resolve({ fs }) }));

const { explorerTree } = await import('./tree');
const { useExplorer } = await import('./explorerStore');
const { idOfDir } = await import('./nodes');

describe('explorer refresh', () => {
  it('keeps the files of open sub-folders after the parent reloads', async () => {
    const root = { id: idOfDir('/w'), kind: 'root' as const, name: 'w', path: '/w', children: [], loaded: false };
    explorerTree.roots = [root];
    explorerTree.byId.set(root.id, root);
    useExplorer.getState().setExpandedFromTree([idOfDir('/w'), idOfDir('/w/dir'), idOfDir('/w/dir/sub')]);
    await explorerTree.load(root);
    files.add('/w/dir/sub/b.cs');
    await Promise.all([explorerTree.refreshDir('/w'), explorerTree.refreshDir('/w/dir/sub')]);
    const sub = explorerTree.get(idOfDir('/w/dir/sub'));
    expect(sub?.children?.map((c) => c.name)).toEqual(['a.cs', 'b.cs']);
    expect(explorerTree.roots[0].children?.[0].children?.[0]).toBe(sub);
  });
});

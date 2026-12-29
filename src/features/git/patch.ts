import { getService } from './controller';
import type { FileChange } from './types';
import { buildPatch, unifiedHunks, type PatchFile } from './diffCore';

export { buildPatch, unifiedHunks, type PatchFile };

/**
 * Text that re-encodes to exactly the same bytes (BOM and CR kept), or undefined for binary / non-UTF-8 content, which a
 * text patch would silently corrupt.
 */
export function exactText(b: Uint8Array): string | undefined {
  if (b.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b);
  } catch {
    return undefined;
  }
}

/** Reads HEAD and working-tree contents of the given changes (HEAD ↔ working tree, binary-looking files skipped). */
export async function collectPatchFiles(root: string, changes: readonly FileChange[]): Promise<{ files: PatchFile[]; skipped: string[] }> {
  const svc = getService();
  const files: PatchFile[] = [];
  const skipped: string[] = [];
  for (const c of changes) {
    if (c.kind === 'ignored' || c.conflict) { skipped.push(c.path); continue; }
    const headBytes = c.kind === 'untracked' || c.kind === 'added' ? null : await svc.readFile(root, 'HEAD', c.origPath ?? c.path).catch(() => null);
    const diskBytes = c.kind === 'deleted' ? null : await svc.readClean(root, c.path).catch(() => null);
    const before = headBytes ? exactText(headBytes) : null;
    const after = diskBytes ? exactText(diskBytes) : null;
    if (before === undefined || after === undefined) { skipped.push(c.path); continue; }
    files.push({ path: c.path, before, after });
  }
  return { files, skipped };
}

/** Self-checks for the diff generator (used by tests/checks/git). */
export function runPatchSelfTests(): { name: string; ok: boolean }[] {
  const t = (name: string, ok: boolean): { name: string; ok: boolean } => ({ name, ok });
  const one = unifiedHunks('a\nb\nc\n', 'a\nB\nc\n');
  const add = unifiedHunks('a\n', 'a\nb\n');
  const far = unifiedHunks(Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n') + '\n', Array.from({ length: 20 }, (_, i) => (i === 1 || i === 18 ? `x${i}` : `l${i}`)).join('\n') + '\n');
  return [
    t('equal → empty', unifiedHunks('x\n', 'x\n') === ''),
    t('single change', one === '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n'),
    t('append', add === '@@ -1 +1,2 @@\n a\n+b\n'),
    t('two far hunks', (far.match(/^@@/gm) ?? []).length === 2),
    t('no-eol marker', unifiedHunks('a', 'a\n') === '@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+a\n'),
    t('Persian lines', unifiedHunks('سلام\nدنیا\n', 'سلام\nجهان\n').includes('-دنیا\n+جهان')),
    t('new file header', buildPatch([{ path: 'n.txt', before: null, after: 'hi\n' }]).startsWith('diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+hi\n')),
    t('deleted file header', buildPatch([{ path: 'd.txt', before: 'bye\n', after: null }]).includes('deleted file mode 100644\n--- a/d.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n')),
  ];
}

import { platform } from '@/app/services';
import { basename, dirname, join } from '@/platform/path';
import { notify } from '@/state/notifications.store';
import { getSession, sessionKey } from './sessions';
import { exportSize, type PictureMeta } from './viewMath';

async function exportBlob(image: PictureMeta & { blob: Blob }): Promise<Blob> {
  const size = exportSize(image);
  if (!size) return image.blob;
  const bitmap = await createImageBitmap(image.blob, { resizeWidth: size.width, resizeHeight: size.height, resizeQuality: 'high' });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The picture could not be encoded.'))), 'image/png'));
  } finally {
    bitmap.close();
  }
}

/** Copies the preview PNG of `path`'s session to the clipboard (transparent background kept; the checker/white/dark backdrop is only CSS). */
export async function copyPreviewImage(path: string | null | undefined): Promise<void> {
  const img = path ? getSession(sessionKey(path))?.image : null;
  if (!img) return void notify({ kind: 'info', title: 'XAML preview', message: 'Nothing rendered yet.', timeoutMs: 2500 });
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': exportBlob(img) })]);
    notify({ kind: 'info', title: 'XAML preview', message: 'Image copied to the clipboard.', timeoutMs: 2000 });
  } catch (e) {
    notify({ kind: 'warning', title: 'Copy image failed', message: `${e instanceof Error ? e.message : String(e)} — use “Save PNG” instead.`, timeoutMs: 4000 });
  }
}

export async function savePreviewPng(path: string | null | undefined): Promise<void> {
  const image = path ? getSession(sessionKey(path))?.image : null;
  if (!image || !path) return void notify({ kind: 'info', title: 'XAML preview', message: 'Nothing rendered yet.', timeoutMs: 2500 });
  const base = basename(path).replace(/\.xaml$/i, '');
  const target = await platform().dialog.saveAs({ defaultPath: join(dirname(path), `${base}.png`) });
  if (!target) return;
  try {
    await platform().fs.writeBytes(target, new Uint8Array(await (await exportBlob(image)).arrayBuffer()));
    notify({ kind: 'info', title: 'XAML preview', message: `Saved ${basename(target)}`, timeoutMs: 2500 });
  } catch (e) {
    notify({ kind: 'error', title: 'Save PNG failed', message: e instanceof Error ? e.message : String(e) });
  }
}

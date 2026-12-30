import type { FileSystemService } from './types';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

export async function readText(fs: FileSystemService, path: string): Promise<string> {
  return decoder.decode(await fs.readBytes(path));
}

export async function writeText(fs: FileSystemService, path: string, text: string, opts?: { atomic?: boolean }): Promise<void> {
  await fs.writeBytes(path, encoder.encode(text), opts);
}

export async function exists(fs: FileSystemService, path: string): Promise<boolean> {
  return (await fs.stat(path)) !== null;
}

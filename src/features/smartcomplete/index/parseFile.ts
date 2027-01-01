import { parseCs } from '@/features/xaml/project/csindex/parser';
import type { CsFileInfo } from '@/features/xaml/project/csindex/types';
import { fnv1a } from '../storage';
import { extractExtras, extractXaml, type Extras, type XamlInfo } from './extract';

/**
 * The expensive half of indexing one file: pure (no DOM, no Tauri, no index state), so it runs in `index.worker.ts`. The result
 * is plain data that `ProjectIndex.apply` merges cheaply on the UI thread.
 */
export type Parsed =
  | { kind: 'cs'; path: string; info: CsFileInfo; extras: Extras }
  | { kind: 'xaml'; path: string; info: XamlInfo };

export interface ParseOptions { stamp?: string; ngram?: boolean }

export function parseFile(path: string, text: string, opts: ParseOptions = {}): Parsed {
  if (/\.xaml$/i.test(path)) return { kind: 'xaml', path, info: extractXaml(path, text) };
  return { kind: 'cs', path, info: parseCs(path, text, opts.stamp ?? fnv1a(text)), extras: extractExtras(text, { tokens: opts.ngram !== false }) };
}

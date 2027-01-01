import { releaseAnalysis } from '../ghost/context';
import { parseFile, type ParseOptions } from './parseFile';

export interface ParseRequest { id: number; path: string; text: string; opts: ParseOptions }

const scope = self as unknown as { onmessage: ((e: MessageEvent<ParseRequest>) => void) | null; postMessage(m: unknown): void };
scope.onmessage = ({ data }) => {
  try {
    scope.postMessage({ id: data.id, result: parseFile(data.path, data.text, data.opts) });
  } catch (e) {
    scope.postMessage({ id: data.id, error: String(e) });
  } finally {
    releaseAnalysis(); // the tokenizer cache would keep the last files alive
  }
};

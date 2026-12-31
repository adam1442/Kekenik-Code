/** Inline chat (Ctrl+I): the request for rewriting some lines and the reading of the answer. Pure. */
import { redact, REDACTED } from '../security/secrets';
import type { ChatMessage } from '../types';
import { toLf } from './diff';
import { AGENT_PROMPT, wrapData } from './loop';

const AROUND = 40;

export interface InlineTarget {
  path: string;
  language: string;
  /** Whole file, LF. */
  text: string;
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
}

export const selectedLines = (t: InlineTarget): string => t.text.split('\n').slice(t.startLine - 1, t.endLine).join('\n');

export function inlineMessages(t: InlineTarget, instruction: string, style: string): ChatMessage[] {
  const selected = selectedLines(t);
  if (redact(selected).count) throw new Error('The selection contains a secret, so it is not sent.');
  const lines = t.text.split('\n');
  const around = (from: number, to: number) => redact(lines.slice(Math.max(0, from), to).join('\n')).text;
  return [
    { role: 'system', content: [AGENT_PROMPT, 'Rewrite ONLY the selected lines. Answer with exactly one fenced code block holding their replacement, keeping the indentation, and nothing else.', style].filter(Boolean).join('\n\n') },
    {
      role: 'user',
      content: [
        `File: ${t.path}`,
        `Before the selection:\n${wrapData('before', around(t.startLine - 1 - AROUND, t.startLine - 1))}`,
        `Selected lines ${t.startLine}-${t.endLine}:\n\`\`\`${t.language}\n${selected}\n\`\`\``,
        `After the selection:\n${wrapData('after', around(t.endLine, t.endLine + AROUND))}`,
        `Instruction: ${instruction}`,
      ].join('\n\n'),
    },
  ];
}

const indent = (l: string | undefined): string => /^[ \t]*/.exec(l ?? '')![0];

/** The new lines from the answer; throws when the answer cannot be used safely. */
export function replacementOf(answer: string, original: string): string {
  const m = /^[ \t]*(`{3,})[^\n]*\n([\s\S]*?)\n?^[ \t]*\1[ \t]*$/m.exec(toLf(answer));
  if (!m) throw new Error('The answer had no complete code block.');
  let lines = m[2]!.split('\n');
  if (!m[2]!.trim()) throw new Error('The answer was empty.');
  if (m[2]!.includes(REDACTED) && !original.includes(REDACTED)) throw new Error(`The answer contains ${REDACTED}.`);
  // Give back the indentation a model dropped.
  const have = indent(original.split('\n').find((l) => l.trim()));
  const got = indent(lines.find((l) => l.trim()));
  if (have.length > got.length && have.startsWith(got)) lines = lines.map((l) => (l.trim() ? have.slice(got.length) + l : l));
  return lines.join('\n');
}

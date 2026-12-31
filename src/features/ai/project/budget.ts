/**
 * Packs one request into the token budget of the chosen model and reports exactly what goes in. Pure; the panel's preview and
 * the request itself both come from `planRequest`, so they cannot differ. Every outgoing text is redacted here.
 */
import { cutAtLine, estimateTokens, tokensToChars } from '../context';
import { redact } from '../security/secrets';
import type { ChatMessage } from '../types';
import type { ChatAttachment, ChatMsg } from '../chat/types';

/** Tokens of everything sent. Free tiers limit tokens per minute far below the context window. */
export function inputBudget(model: { context?: number; tpm?: number } = {}): number {
  const context = model.context ?? 8192;
  let budget = Math.min(24_000, Math.max(1500, Math.floor(context * 0.6)));
  if (model.tpm) budget = Math.min(budget, Math.max(1500, Math.floor(model.tpm * 0.75)));
  return budget;
}

export interface PlanItem {
  label: string;
  kind: string;
  tokens: number;
  state: 'full' | 'cut' | 'dropped';
  redactions: number;
}

export interface Plan {
  messages: ChatMessage[];
  items: PlanItem[];
  usedTokens: number;
  budget: number;
  redactions: number;
}

export function fenceBlock(a: ChatAttachment, text = a.text): string {
  let fence = '```';
  while (text.includes(fence)) fence += '`';
  return `Attached ${a.kind} \`${a.label}\`:\n${fence}${a.language ?? ''}\n${text}\n${fence}`;
}

export interface PlanInput {
  system: string;
  history: ChatMsg[];
  budget: number;
  /** Extra parts of the system message (project facts, knowledge), in order of importance; dropped whole. */
  extras?: { label: string; kind: string; text: string }[];
}

export function planRequest({ system, history, budget, extras = [] }: PlanInput): Plan {
  const items: PlanItem[] = [];
  let used = 0;
  let redactions = 0;
  const clean = (text: string): { text: string; count: number } => {
    const r = redact(text);
    redactions += r.count;
    return r;
  };
  const add = (label: string, kind: string, text: string, state: PlanItem['state'], count = 0): void => {
    const tokens = state === 'dropped' ? 0 : estimateTokens(text);
    used += tokens;
    items.push({ label, kind, tokens, state, redactions: count });
  };

  add('System prompt', 'system', system, 'full');

  let last = history.length - 1;
  while (last >= 0 && history[last]!.role !== 'user') last--;
  const question = last >= 0 ? history[last]! : undefined;
  const typed = clean(question?.content ?? '');
  if (question) add('Your message', 'message', typed.text, 'full', typed.count);

  // Attachments of the current question: what the user picked before what was added automatically.
  const blocks: string[] = [];
  const attached = [...(question?.attachments ?? [])].sort((a, b) => Number(!!a.auto) - Number(!!b.auto));
  for (const a of attached) {
    const r = clean(a.text);
    const count = r.count + (a.redactions ?? 0);
    redactions += a.redactions ?? 0;
    let block = fenceBlock(a, r.text);
    let state: PlanItem['state'] = 'full';
    const room = budget - used;
    if (estimateTokens(block) > room) {
      const chars = tokensToChars(room - 60);
      if (chars < 400) state = 'dropped';
      else {
        const keepEnd = a.kind === 'terminal';
        const part = keepEnd ? cutAtLine(r.text.slice(-chars), 'start') : cutAtLine(r.text.slice(0, chars), 'end');
        block = `${fenceBlock(a, part)}\n(cut to fit the model)`;
        state = 'cut';
      }
    }
    add(a.label, a.kind, block, state, count);
    if (state !== 'dropped') blocks.push(block);
  }

  const notes: string[] = [];
  for (const e of extras) {
    const r = clean(e.text);
    const fits = used + estimateTokens(r.text) <= budget;
    add(e.label, e.kind, r.text, fits ? 'full' : 'dropped', r.count);
    if (fits) notes.push(r.text);
  }

  // Earlier turns, newest first, as long as they fit. A file sent again below is only named; files that do not fit are
  // left out of their message before the message itself is given up.
  const current = new Set(attached.map((a) => a.text));
  const earlier: ChatMessage[] = [];
  let historyTokens = 0;
  for (let i = last - 1; i >= 0; i--) {
    const m = history[i]!;
    const files = m.role === 'user' ? m.attachments ?? [] : [];
    const body = [...files.map((a) => (current.has(a.text) ? `(Attached \`${a.label}\`: see below.)` : fenceBlock(a))), m.content].join('\n\n');
    if (!body.trim()) continue;
    let content = redact(body).text;
    let t = estimateTokens(content);
    if (files.length && used + historyTokens + t > budget) {
      content = redact(`${files.map((a) => `(Attached \`${a.label}\` earlier.)`).join('\n')}\n\n${m.content}`).text;
      t = estimateTokens(content);
    }
    if (used + historyTokens + t > budget) break;
    historyTokens += t;
    earlier.unshift({ role: m.role, content });
  }
  while (earlier.length && earlier[0]!.role === 'assistant') historyTokens -= estimateTokens(earlier.shift()!.content);
  if (earlier.length) {
    used += historyTokens;
    items.push({ label: `Earlier messages (${earlier.length})`, kind: 'history', tokens: historyTokens, state: 'full', redactions: 0 });
  }

  const messages: ChatMessage[] = [{ role: 'system', content: [system, ...notes].join('\n\n') }, ...earlier];
  if (question) messages.push({ role: 'user', content: [...blocks, typed.text].join('\n\n') });
  return { messages, items, usedTokens: used, budget, redactions };
}

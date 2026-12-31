/** OpenAI-compatible chat: request body and assembly of streamed (or whole) answers. */
import type { ChatRequest } from '../types';

export function toWireBody(req: ChatRequest, model: string, streamUsage: boolean): Record<string, unknown> {
  return {
    model,
    stream: true,
    ...(streamUsage ? { stream_options: { include_usage: true } } : {}),
    messages: req.messages.map((m) => {
      if (m.role === 'tool') return { role: 'tool', content: m.content, tool_call_id: m.toolCallId ?? '' };
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return { role: 'assistant', content: m.content || null, tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: t.arguments } })) };
      }
      return { role: m.role, content: m.content, ...(m.name ? { name: m.name } : {}) };
    }),
    ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.tools?.length ? { tools: req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) } : {}),
  };
}

/** Rough token count when the API reports none. Non-Latin text (Persian) needs more tokens per character. */
export function estimateTokens(text: string): number {
  // eslint-disable-next-line no-control-regex
  const other = text.replace(/[\x00-\x7f]/g, '').length;
  return Math.ceil((text.length - other) / 4 + other / 2);
}

export interface ToolCall { id: string; name: string; arguments: string }

export interface Delta { text?: string; reasoning?: string }

interface Choice {
  delta?: Part;
  message?: Part;
  finish_reason?: string | null;
}
interface Part {
  content?: unknown;
  reasoning?: unknown;
  reasoning_content?: unknown;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: unknown } }[];
}

/** Collects one answer. Tool calls are only handed out after the answer is complete, so a broken stream never runs a tool. */
export class Assembler {
  text = '';
  reasoning = '';
  private calls = new Map<number, ToolCall>();
  finishReason: string | undefined;
  private sawDone = false;
  usage: { input?: number; output?: number } = {};
  /** An error object sent inside a 200 answer. */
  error: { status?: number; message: string } | undefined;

  /** One `data:` payload, or a whole non-streamed completion. */
  feed(payload: string): Delta {
    if (payload === '[DONE]') { this.sawDone = true; return {}; }
    let json: { choices?: Choice[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null; x_groq?: { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }; error?: { code?: unknown; message?: unknown } | string };
    try { json = JSON.parse(payload) as typeof json; } catch { return {}; } // keep-alive comments and junk lines
    if (json.error) {
      const e = typeof json.error === 'string' ? { message: json.error, code: undefined } : json.error;
      this.error = { status: typeof e.code === 'number' ? e.code : undefined, message: String(e.message ?? 'error') };
      return {};
    }
    const u = json.usage ?? json.x_groq?.usage;
    if (typeof u?.prompt_tokens === 'number') this.usage.input = u.prompt_tokens;
    if (typeof u?.completion_tokens === 'number') this.usage.output = u.completion_tokens;
    const choice = json.choices?.[0];
    if (!choice) return {};
    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    if (choice.message) this.sawDone = true; // a whole (non-streamed) completion
    const part = choice.delta ?? choice.message;
    const out: Delta = {};
    if (!part) return out;
    if (typeof part.content === 'string' && part.content) { this.text += part.content; out.text = part.content; }
    const r = part.reasoning_content ?? part.reasoning;
    if (typeof r === 'string' && r) { this.reasoning += r; out.reasoning = r; }
    part.tool_calls?.forEach((c, i) => {
      const index = c.index ?? i;
      const cur = this.calls.get(index) ?? { id: '', name: '', arguments: '' };
      if (c.id) cur.id = c.id;
      if (c.function?.name && !cur.name) cur.name = c.function.name;
      const a = c.function?.arguments;
      if (typeof a === 'string') cur.arguments += a;
      else if (a && typeof a === 'object') cur.arguments = JSON.stringify(a);
      this.calls.set(index, cur);
    });
    return out;
  }

  /** The provider said the answer is finished (not just that the connection closed). */
  get complete(): boolean {
    return this.sawDone || this.finishReason !== undefined;
  }

  get hasToolCalls(): boolean {
    return this.calls.size > 0;
  }

  /** `null` when a call is unusable (no name or broken JSON). */
  toolCalls(): { id: string; name: string; arguments: string; input: unknown }[] | null {
    const out = [];
    for (const [i, c] of [...this.calls].sort((a, b) => a[0] - b[0])) {
      let input: unknown;
      try { input = JSON.parse(c.arguments || '{}'); } catch { return null; }
      if (!c.name) return null;
      out.push({ id: c.id || `call_${i}`, name: c.name, arguments: c.arguments || '{}', input });
    }
    return out;
  }
}

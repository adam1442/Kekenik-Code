/** One Edit / Agent turn on top of the request the chat already built (prompt, attachments, history). */
import type { ChatMessage } from '../types';
import type { ChangeSet } from './changes';
import type { AgentDeps } from './deps';
import { AGENT_PROMPT, AGENT_TOOLS_HINT, editFormatPrompt, runAgent, type LoopInput, type LoopResult } from './loop';
import { EditSession } from './session';
import { createTools } from './tools';

export type TurnInput = Pick<LoopInput, 'ai' | 'signal' | 'model' | 'conversationId' | 'approve' | 'onStep' | 'onText' | 'onChunk' | 'limits'> & {
  mode: 'edit' | 'agent';
  messages: ChatMessage[];
  round: number;
};

export async function runTurn(deps: AgentDeps, input: TurnInput): Promise<LoopResult & { changes?: ChangeSet }> {
  const session = new EditSession(deps.host);
  const active = deps.activePath();
  const style = deps.style(active, active ? ((await deps.host.read(active).catch(() => null)) ?? '') : '');
  const rules = [AGENT_PROMPT, input.mode === 'agent' ? AGENT_TOOLS_HINT : editFormatPrompt(), style].filter(Boolean).join('\n\n');
  const [first, ...rest] = input.messages;
  const messages: ChatMessage[] = first?.role === 'system' ? [{ role: 'system', content: `${first.content}\n\n${rules}` }, ...rest] : [{ role: 'system', content: rules }, ...input.messages];
  const done = (r: LoopResult) => {
    const files = session.changes();
    return { ...r, ...(files.length ? { changes: { files, round: input.round } } : {}) };
  };
  try {
    return done(await runAgent({ ...input, messages, session, tools: input.mode === 'agent' ? createTools(session) : null }));
  } catch (e) {
    // What was already proposed is still worth reviewing.
    if (!session.changes().length) throw e;
    return done({ stopped: 'interrupted', text: '', message: e instanceof Error ? e.message : String(e) });
  }
}

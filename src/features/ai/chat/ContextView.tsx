/** "What will be sent": every part of the request with its size, the exact text, and the editable system prompt. */
import { useEffect, useState } from 'react';
import { useStore } from 'zustand';
import { Button } from '@/ui/Button';
import { activePrompt, DEFAULT_PROMPT, PROMPT_VERSION } from '../dotnet/prompt';
import type { Plan } from '../project/budget';
import { directionOf } from './bidi';
import { chatServices, chatStore } from './services';

function PromptEditor({ onSaved }: { onSaved(): void }) {
  const [state, setState] = useState<ReturnType<typeof activePrompt> | null>(null);
  const [text, setText] = useState('');
  useEffect(() => {
    let live = true;
    void Promise.resolve(chatServices().savedPrompt?.()).catch(() => undefined).then((saved) => {
      if (!live) return;
      const next = activePrompt(saved);
      setState(next);
      setText(next.text);
    });
    return () => { live = false; };
  }, []);
  const store = async (value: string | null): Promise<void> => {
    await chatServices().savePrompt?.(value === null ? null : { version: PROMPT_VERSION, text: value });
    setState(activePrompt(value === null ? undefined : { version: PROMPT_VERSION, text: value }));
    setText(value ?? DEFAULT_PROMPT);
    onSaved();
  };
  if (!state) return null;
  return (
    <details className="chat-reasoning">
      <summary>System prompt (version {PROMPT_VERSION}{state.edited ? ', edited' : ''})</summary>
      {state.outdated && <div className="chat-warn">A newer default prompt exists. Reset to use it.</div>}
      <textarea className="chat-input chat-textarea" aria-label="System prompt" dir="ltr" rows={10} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="chat-row">
        <Button size="sm" variant="primary" disabled={!text.trim() || text === state.text} onClick={() => void store(text)}>Save</Button>
        <Button size="sm" disabled={!state.edited} onClick={() => void store(null)}>Reset to default</Button>
      </div>
    </details>
  );
}

export function ContextView({ onClose }: { onClose(): void }) {
  const draft = useStore(chatStore(), (s) => s.draft);
  const attachments = useStore(chatStore(), (s) => s.attachments);
  const includeActive = useStore(chatStore(), (s) => s.includeActive);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState('');
  const [round, setRound] = useState(0);
  useEffect(() => {
    let live = true;
    // Typing must not re-read files on every key.
    const timer = setTimeout(() => {
      chatStore().getState().preview(draft).then(
        (next) => { if (live) { setPlan(next); setError(''); } },
        (e: unknown) => { if (live) setError(e instanceof Error ? e.message : String(e)); },
      );
    }, 300);
    return () => { live = false; clearTimeout(timer); };
  }, [draft, attachments, includeActive, round]);

  return (
    <div className="chat-messages chat-context" aria-label="Context">
      <div className="chat-row">
        <strong>What will be sent</strong>
        <span className="chat-spacer" />
        <button type="button" className="chat-link" onClick={onClose}>Close</button>
      </div>
      {error && <div className="chat-warn" role="alert">{error}</div>}
      {plan && (
        <>
          <div className="chat-meta" dir="ltr">≈{plan.usedTokens} of {plan.budget} tokens{plan.redactions ? ` · ${plan.redactions} secret value(s) redacted` : ''}</div>
          <table className="chat-context-table">
            <tbody>
              {plan.items.map((item, i) => (
                <tr key={i} data-state={item.state}>
                  <td><bdi dir="ltr">{item.label}</bdi></td>
                  <td>{item.state === 'dropped' ? 'does not fit' : `≈${item.tokens}${item.state === 'cut' ? ' (cut)' : ''}`}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {plan.messages.map((m, i) => (
            <details key={i} className="chat-reasoning">
              <summary>{m.role} message</summary>
              <pre className="md-pre" dir={directionOf(m.content)}>{m.content}</pre>
            </details>
          ))}
        </>
      )}
      <PromptEditor onSaved={() => setRound((n) => n + 1)} />
    </div>
  );
}

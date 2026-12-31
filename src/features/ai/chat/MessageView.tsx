import { memo, useMemo, useState } from 'react';
import { openSettings } from '@/features/settings/dialogStore';
import { Button } from '@/ui/Button';
import { writeClipboard } from '@/ui/clipboard';
import { directionOf } from './bidi';
import { Changes, Steps, type ReviewActions } from './ChangesView';
import { ChatMarkdown, isolate } from './ChatMarkdown';
import { ModelPicker } from './ModelPicker';
import type { ChatMsg } from './types';

export interface MessageActions extends ReviewActions {
  regenerate(id: string, model?: string): void;
  edit(id: string, text: string): void;
  continueAnswer(id: string): void;
  openLink(url: string): void;
  problem(message: string): void;
}

/** What the user typed is shown as typed (no Markdown), one direction per line. */
function PlainText({ text }: { text: string }) {
  return <>{text.split('\n').map((line, i) => <div key={i} className="chat-line" dir={directionOf(line)}>{line ? isolate(line) : <br />}</div>)}</>;
}

function UserMessage({ m, busy, actions }: { m: ChatMsg; busy: boolean; actions: MessageActions }) {
  const [draft, setDraft] = useState<string | null>(null);
  const submit = (): void => {
    if (draft?.trim() && !busy) { actions.edit(m.id, draft); setDraft(null); }
  };
  return (
    <article className="chat-msg chat-user" aria-label="You">
      {m.attachments?.map((a) => <span key={a.id} className="chat-chip"><bdi dir="ltr">{a.label}</bdi></span>)}
      {draft === null ? (
        <>
          <PlainText text={m.content} />
          <div className="chat-tools">
            <button type="button" className="chat-link" disabled={busy} onClick={() => setDraft(m.content)}>Edit</button>
            <button type="button" className="chat-link" onClick={() => void writeClipboard(m.content)}>Copy</button>
          </div>
        </>
      ) : (
        <>
          <textarea
            className="chat-input chat-textarea" autoFocus rows={3} aria-label="Edit message" dir={directionOf(draft)} value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setDraft(null);
              else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
            }}
          />
          <div className="chat-row">
            <Button size="sm" variant="primary" disabled={busy || !draft.trim()} onClick={submit}>Send</Button>
            <Button size="sm" onClick={() => setDraft(null)}>Cancel</Button>
            <span className="chat-meta">Later messages are replaced.</span>
          </div>
        </>
      )}
    </article>
  );
}

function AssistantMessage({ m, chatId, busy, last, actions }: { m: ChatMsg; chatId: string; busy: boolean; last: boolean; actions: MessageActions }) {
  const [picking, setPicking] = useState(false);
  const live = m.status === 'streaming';
  const codeActions = useMemo(() => ({ chatId, messageId: m.id, onProblem: actions.problem }), [chatId, m.id, actions]);
  const s = m.stats;
  return (
    <article className="chat-msg chat-assistant" aria-label="Assistant" aria-busy={live}>
      {m.notice && <div className="chat-warn" role="status">{m.notice}</div>}
      {m.reasoning && (
        <details className="chat-reasoning">
          <summary>Thinking</summary>
          <div dir={directionOf(m.reasoning)}>{m.reasoning}</div>
        </details>
      )}
      {!!m.steps?.length && <Steps steps={m.steps} onApprove={actions.approve} />}
      <ChatMarkdown source={m.content} streaming={live} actions={codeActions} onOpenLink={actions.openLink} />
      {!live && m.changes && <Changes set={m.changes} messageId={m.id} busy={busy} actions={actions} />}
      {live && !m.content && <div className="chat-meta">Waiting for the model…</div>}
      {m.status === 'cancelled' && <div className="chat-meta">Stopped.</div>}
      {m.status === 'interrupted' && (
        <div className="chat-warn">
          {m.error}
          {last && <Button size="sm" disabled={busy} onClick={() => actions.continueAnswer(m.id)}>Continue with next model</Button>}
        </div>
      )}
      {m.status === 'error' && (
        <div className="chat-warn" role="alert">
          <span dir="auto">{m.error}</span>
          <Button size="sm" onClick={() => openSettings('AI ▸ Network')}>Network settings</Button>
        </div>
      )}
      {!live && (
        <footer className="chat-footer">
          <span className="chat-meta" dir="ltr">
            {[
              m.model ? `${m.model.model} · ${m.model.provider}` : undefined,
              s?.inputTokens !== undefined ? `${s.estimated ? '≈' : ''}${s.inputTokens} in / ${s.outputTokens ?? 0} out` : undefined,
              s ? `${(s.ms / 1000).toFixed(1)} s` : undefined,
            ].filter(Boolean).join(' · ')}
          </span>
          <button type="button" className="chat-link" onClick={() => void writeClipboard(m.content)}>Copy</button>
          <button type="button" className="chat-link" disabled={busy} onClick={() => actions.regenerate(m.id)}>Regenerate</button>
          <button type="button" className="chat-link" disabled={busy} aria-haspopup="dialog" onMouseDown={(e) => e.preventDefault()} onClick={() => setPicking(!picking)}>With another model ▾</button>
        </footer>
      )}
      {picking && <ModelPicker value={m.model ? `${m.model.provider}/${m.model.model}` : 'auto'} onPick={(model) => actions.regenerate(m.id, model)} onClose={() => setPicking(false)} />}
    </article>
  );
}

export const MessageView = memo(function MessageView(p: { m: ChatMsg; chatId: string; busy: boolean; last: boolean; actions: MessageActions }) {
  return p.m.role === 'user' ? <UserMessage m={p.m} busy={p.busy} actions={p.actions} /> : <AssistantMessage {...p} />;
});

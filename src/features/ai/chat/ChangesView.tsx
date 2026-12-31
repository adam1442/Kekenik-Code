/** The live steps of an Edit / Agent turn and the review of what it proposes. Nothing is written without a click here. */
import { memo, useMemo, useState } from 'react';
import { EditorService } from '@/features/editor/service/EditorService';
import { Button } from '@/ui/Button';
import { count, hunksOf, type ChangeFile, type ChangeSet, type HunkState, type Selection } from '../agent/changes';
import type { AgentStep } from '../agent/loop';
import { isSensitivePath } from '../agent/guard';
import { MAX_FIX_ROUNDS, type ChangeAction } from './store';

export interface ReviewActions {
  approve(stepId: string, allow: boolean): void;
  review(messageId: string, action: ChangeAction, sel?: Selection): void;
  fixErrors(messageId: string): void;
}

const ICON: Record<AgentStep['status'], string> = { running: '…', waiting: '?', ok: '✓', error: '✕', denied: '⊘' };
const STATE: Record<HunkState, string> = { pending: '', accepted: 'Applied', rejected: 'Rejected', reverted: 'Reverted' };

export function Steps({ steps, onApprove }: { steps: AgentStep[]; onApprove: ReviewActions['approve'] }) {
  return (
    <ol className="chat-steps" aria-label="Steps">
      {steps.map((s) => (
        <li key={s.id} data-status={s.status}>
          <span aria-hidden="true">{ICON[s.status]}</span>
          {s.detail ? (
            <details>
              <summary dir="auto">{s.title}</summary>
              <pre dir="ltr">{s.detail}</pre>
            </details>
          ) : <span dir="auto">{s.title}</span>}
          {s.status === 'waiting' && (
            <div className="chat-approval" role="alert">
              <span>This runs code of the project on your PC.</span>
              <Button size="sm" variant="primary" onClick={() => onApprove(s.id, true)}>Allow</Button>
              <Button size="sm" onClick={() => onApprove(s.id, false)}>Deny</Button>
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}

function FileReview({ f, messageId, busy, actions }: { f: ChangeFile; messageId: string; busy: boolean; actions: ReviewActions }) {
  const [open, setOpen] = useState(true);
  const hunks = useMemo(() => hunksOf(f), [f.base, f.proposed]); // eslint-disable-line react-hooks/exhaustive-deps
  const old = useMemo(() => f.base?.split('\n') ?? [], [f.base]);
  const pending = f.states.includes('pending');
  const act = (action: ChangeAction, hunk?: number) => actions.review(messageId, action, { path: f.path, ...(hunk === undefined ? {} : { hunk }) });
  const line = (kind: ' ' | '+' | '-', text: string, key: string) => <div key={key} data-kind={kind}>{kind} {text}</div>;
  return (
    <section className="chat-file" aria-label={f.path}>
      <header className="chat-row">
        <button type="button" className="chat-link" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? '▾' : '▸'} <bdi dir="ltr">{f.path}</bdi></button>
        {f.base === null && <span className="chat-meta">new file</span>}
        <span className="chat-spacer" />
        <button type="button" className="chat-link" onClick={() => EditorService.openDiff({ label: 'Before', text: f.base ?? '', path: f.path }, { label: 'Proposed', text: f.proposed, path: f.path }, { title: f.path })}>Open diff</button>
        {pending && <button type="button" className="chat-link" disabled={busy} onClick={() => act('accept')}>Accept file</button>}
        {pending && <button type="button" className="chat-link" disabled={busy} onClick={() => act('reject')}>Reject file</button>}
      </header>
      {isSensitivePath(f.path) && <div className="chat-warn">This file can change what runs when the project is built or opened. Read it carefully.</div>}
      {f.conflict && <div className="chat-warn" role="alert">{f.conflict}</div>}
      {open && hunks.map((h, i) => (
        <div key={i} className="chat-hunk" data-state={f.states[i]}>
          <div className="chat-row">
            <span className="chat-meta" dir="ltr">line {h.aStart + 1}</span>
            <span className="chat-spacer" />
            {f.states[i] === 'pending' ? (
              <>
                <Button size="sm" disabled={busy} onClick={() => act('accept', i)}>Accept</Button>
                <Button size="sm" disabled={busy} onClick={() => act('reject', i)}>Reject</Button>
              </>
            ) : <span className="chat-meta">{STATE[f.states[i]!]}</span>}
          </div>
          <pre className="chat-diff" dir="ltr">
            {old.slice(Math.max(0, h.aStart - 2), h.aStart).map((t, k) => line(' ', t, `a${k}`))}
            {old.slice(h.aStart, h.aEnd).map((t, k) => line('-', t, `d${k}`))}
            {h.lines.map((t, k) => line('+', t, `i${k}`))}
            {old.slice(h.aEnd, h.aEnd + 2).map((t, k) => line(' ', t, `b${k}`))}
          </pre>
        </div>
      ))}
    </section>
  );
}

export const Changes = memo(function Changes({ set, messageId, busy, actions }: { set: ChangeSet; messageId: string; busy: boolean; actions: ReviewActions }) {
  const pending = count(set, 'pending');
  const applied = count(set, 'accepted');
  return (
    <div className="chat-changes">
      <div className="chat-row">
        <strong>{set.files.length} file{set.files.length === 1 ? '' : 's'} changed</strong>
        <span className="chat-spacer" />
        {pending > 0 && <Button size="sm" variant="primary" disabled={busy} onClick={() => actions.review(messageId, 'accept')}>Accept all</Button>}
        {pending > 0 && <Button size="sm" disabled={busy} onClick={() => actions.review(messageId, 'reject')}>Reject all</Button>}
        {applied > 0 && <Button size="sm" disabled={busy} onClick={() => actions.review(messageId, 'revert')}>Revert turn</Button>}
      </div>
      {set.files.map((f) => <FileReview key={f.path} f={f} messageId={messageId} busy={busy} actions={actions} />)}
      {!!set.newErrors?.length && (
        <div className="chat-warn" role="status">
          <div>{set.newErrors.length} new error{set.newErrors.length === 1 ? '' : 's'} after applying:</div>
          {set.newErrors.slice(0, 5).map((e, i) => <div key={i} dir="ltr">{e}</div>)}
          {set.round < MAX_FIX_ROUNDS
            ? <Button size="sm" disabled={busy} onClick={() => actions.fixErrors(messageId)}>Suggest a fix</Button>
            : <div className="chat-meta">Two fix rounds were tried. Check the remaining errors yourself.</div>}
        </div>
      )}
    </div>
  );
});

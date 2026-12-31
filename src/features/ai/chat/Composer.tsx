/** Multi-line input: Enter sends, Shift+Enter is a new line, ↑ / ↓ walk through earlier prompts, Persian aware. */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { IconButton } from '@/ui/IconButton';
import { directionOf, wantsHalfSpace, ZWNJ } from './bidi';
import { activeContext } from './editorBridge';
import { ModelPicker } from './ModelPicker';
import { takeFocusRequest } from './register';
import type { ChatAttachment } from './types';

export interface ComposerProps {
  model: string;
  streaming: boolean;
  attachments: ChatAttachment[];
  /** Earlier prompts, oldest first. */
  history: string[];
  initialDraft: string;
  onDraft(text: string): void;
  onSend(text: string): Promise<boolean>;
  onStop(): void;
  onModel(model: string): void;
  onAttach(a: ChatAttachment): void;
  onDetach(id: string): void;
  onProblem(message: string): void;
}

export function Composer(p: ComposerProps) {
  const [text, setText] = useState(p.initialDraft);
  const [picking, setPicking] = useState(false);
  /** Position in the history (null = writing a new prompt) and the draft to return to. */
  const at = useRef<{ index: number; draft: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);

  const onDraft = p.onDraft;
  useEffect(() => { onDraft(text); }, [text, onDraft]);
  // Focus only when the user asked for the chat (shortcut / palette), never on start-up.
  useEffect(() => { if (takeFocusRequest()) box.current?.focus(); }, []);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    if (caret.current !== null) {
      el.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  }, [text]);

  const send = async (): Promise<void> => {
    const sent = text;
    if (!sent.trim() || p.streaming) return;
    if (await p.onSend(sent)) {
      at.current = null;
      setText((now) => (now === sent ? '' : now));
    }
  };

  const recall = (step: -1 | 1): boolean => {
    const h = p.history;
    const current = at.current ?? { index: h.length, draft: text };
    const index = current.index + step;
    if (index < 0 || index > h.length) return false;
    const next = index === h.length ? current.draft : h[index]!;
    at.current = index === h.length ? null : { index, draft: current.draft };
    caret.current = step === -1 ? 0 : next.length;
    setText(next);
    return true;
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    const plain = !e.ctrlKey && !e.altKey && !e.metaKey;
    if (e.key === 'Enter' && !e.shiftKey && plain) {
      e.preventDefault();
      void send();
    } else if (e.key === 'ArrowUp' && plain && !e.shiftKey && el.selectionStart === 0 && el.selectionEnd === 0) {
      if (recall(-1)) e.preventDefault();
    } else if (e.key === 'ArrowDown' && plain && !e.shiftKey && at.current && el.selectionStart === el.value.length) {
      if (recall(1)) e.preventDefault();
    } else if (e.key === ' ' && e.shiftKey && plain && wantsHalfSpace(el.value.slice(0, el.selectionStart))) {
      e.preventDefault();
      const start = el.selectionStart;
      caret.current = start + 1;
      // `insertText` keeps the native undo stack; the manual path is for hosts without it.
      if (!document.execCommand?.('insertText', false, ZWNJ)) setText(el.value.slice(0, start) + ZWNJ + el.value.slice(el.selectionEnd));
      else caret.current = null;
    } else if (e.key === 'Escape' && p.streaming) {
      e.preventDefault();
      p.onStop();
    }
  };

  const attach = (): void => {
    const a = activeContext();
    if (typeof a === 'string') p.onProblem(a);
    else p.onAttach(a);
  };

  return (
    <div className="chat-composer">
      {p.attachments.length > 0 && (
        <div className="chat-chips">
          {p.attachments.map((a) => (
            <span key={a.id} className="chat-chip">
              <bdi dir="ltr">{a.label}</bdi>
              <button type="button" aria-label={`Remove ${a.label}`} onClick={() => p.onDetach(a.id)}>×</button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={box} className="chat-input chat-textarea" rows={2} aria-label="Message" placeholder="Ask about your code"
        dir={text ? directionOf(text) : 'auto'} value={text}
        onChange={(e) => { at.current = null; setText(e.target.value); }} onKeyDown={onKeyDown}
      />
      <div className="chat-bar">
        <IconButton icon="paperclip" title="Attach selection or current file" size="sm" onClick={attach} />
        <select className="chat-select" aria-label="Chat mode" value="ask" onChange={() => undefined}>
          <option value="ask">Ask</option>
          <option value="edit" disabled>Edit (coming soon)</option>
          <option value="agent" disabled>Agent (coming soon)</option>
        </select>
        <button type="button" className="chat-model" onMouseDown={(e) => e.preventDefault()} aria-haspopup="dialog" aria-expanded={picking} title={p.model} onClick={() => setPicking(!picking)}>
          <bdi dir="ltr">{p.model === 'auto' ? 'Auto' : p.model.slice(p.model.indexOf('/') + 1)}</bdi> ▾
        </button>
        <span className="chat-spacer" />
        {p.streaming
          ? <IconButton icon="stop" title="Stop" size="sm" onClick={p.onStop} />
          : <IconButton icon="run" title="Send" size="sm" disabled={!text.trim()} onClick={() => void send()} />}
      </div>
      {picking && <ModelPicker value={p.model} onPick={p.onModel} onClose={() => setPicking(false)} />}
    </div>
  );
}

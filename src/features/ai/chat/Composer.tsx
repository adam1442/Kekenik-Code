/** Multi-line input: Enter sends, Shift+Enter is a new line, ↑ / ↓ walk through earlier prompts, Persian aware. */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { IconButton } from '@/ui/IconButton';
import { directionOf, wantsHalfSpace, ZWNJ } from './bidi';
import { activeContext } from './editorBridge';
import { ModelPicker } from './ModelPicker';
import { takeFocusRequest } from './register';
import { mentionAt, type Mention } from '../refs/parse';
import type { Suggestion } from '../refs/suggest';
import { TAB_DRAG_MIME } from '@/features/editor/ui/dragMime';
import type { ChatAttachment, ChatMode } from './types';

export interface ComposerProps {
  model: string;
  mode: ChatMode;
  /** Absent = only Ask is available. */
  onMode?(mode: ChatMode): void;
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
  /** The file in the editor: a chip that is sent unless removed. */
  activeFile?: string;
  onDropActive?(): void;
  suggest?(mention: Mention): Promise<Suggestion[]>;
  /** Text to add for dropped paths. */
  dropText?(paths: string[]): string;
  onShowContext?(): void;
  injected?: { text: string; id: number } | null;
}

export function Composer(p: ComposerProps) {
  const [text, setText] = useState(p.initialDraft);
  const [picking, setPicking] = useState(false);
  /** Position in the history (null = writing a new prompt) and the draft to return to. */
  const at = useRef<{ index: number; draft: string } | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const [menu, setMenu] = useState<{ start: number; end: number; items: Suggestion[]; index: number } | null>(null);
  const wanted = useRef(0);

  const lookUp = (value: string, position: number): void => {
    const ticket = ++wanted.current;
    const mention = p.suggest ? mentionAt(value, position) : null;
    if (!mention) { setMenu(null); return; }
    void p.suggest!(mention).then(
      (items) => {
        if (ticket !== wanted.current) return;
        // Nothing left to complete: Enter must send.
        const done = items.length === 1 && items[0]!.insert === value.slice(mention.start, position);
        setMenu(items.length && !done ? { start: mention.start, end: position, items, index: 0 } : null);
      },
      () => setMenu(null),
    );
  };

  const choose = (s: Suggestion): void => {
    if (!menu) return;
    const open = s.insert.endsWith(':');
    const inserted = open ? s.insert : `${s.insert} `;
    const next = text.slice(0, menu.start) + inserted + text.slice(menu.end);
    caret.current = menu.start + inserted.length;
    setText(next);
    setMenu(null);
    if (open) lookUp(next, menu.start + inserted.length);
    box.current?.focus();
  };

  const droppable = (types: readonly string[]): boolean => types.includes(TAB_DRAG_MIME) || types.includes('text/plain');
  const drop = (data: DataTransfer): void => {
    const tab = data.getData(TAB_DRAG_MIME);
    let paths: string[] = [];
    try {
      paths = tab ? [String((JSON.parse(tab) as { path: unknown }).path)] : data.getData('text/plain').split('\n').filter(Boolean);
    } catch {
      return;
    }
    const add = p.dropText?.(paths);
    if (add) setText((now) => `${now}${now && !/\s$/.test(now) ? ' ' : ''}${add} `);
  };

  const injected = p.injected;
  useEffect(() => { if (injected) { setText(injected.text); box.current?.focus(); } }, [injected]);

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
    if (menu && plain && !e.shiftKey && ['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape'].includes(e.key)) {
      e.preventDefault();
      const n = menu.items.length;
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') setMenu({ ...menu, index: (menu.index + (e.key === 'ArrowUp' ? n - 1 : 1)) % n });
      else if (e.key === 'Escape') { wanted.current++; setMenu(null); }
      else choose(menu.items[menu.index]!);
    } else if (e.key === 'Enter' && !e.shiftKey && plain) {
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
    <div
      className="chat-composer"
      onDragOver={(e) => { if (droppable(e.dataTransfer.types)) { e.preventDefault(); e.dataTransfer.dropEffect = e.dataTransfer.effectAllowed === 'move' ? 'move' : 'copy'; } }}
      onDrop={(e) => { if (droppable(e.dataTransfer.types)) { e.preventDefault(); drop(e.dataTransfer); } }}
    >
      {menu && (
        <ul className="chat-suggest" role="listbox" aria-label="References">
          {menu.items.map((s, i) => (
            <li key={`${s.insert}-${i}`} role="option" aria-selected={i === menu.index} onMouseDown={(e) => { e.preventDefault(); choose(s); }}>
              <bdi dir="ltr">{s.label}</bdi>
              {s.detail && <span className="chat-meta" dir="ltr">{s.detail}</span>}
            </li>
          ))}
        </ul>
      )}
      {(p.attachments.length > 0 || p.activeFile) && (
        <div className="chat-chips">
          {p.activeFile && (
            <span className="chat-chip chat-chip-active" title="The current file (or selection) is sent with your message">
              <bdi dir="ltr">{p.activeFile}</bdi>
              <button type="button" aria-label="Do not send the current file" onClick={p.onDropActive}>×</button>
            </span>
          )}
          {p.attachments.map((a) => (
            <span key={a.id} className="chat-chip">
              <bdi dir="ltr">{a.label}</bdi>
              <button type="button" aria-label={`Remove ${a.label}`} onClick={() => p.onDetach(a.id)}>×</button>
            </span>
          ))}
        </div>
      )}
      <textarea
        ref={box} className="chat-input chat-textarea" rows={2} aria-label="Message" placeholder={p.mode === 'ask' ? 'Ask about your code' : p.mode === 'edit' ? 'Describe the change' : 'Give the agent a task'}
        dir={text ? directionOf(text) : 'auto'} value={text}
        onChange={(e) => { at.current = null; setText(e.target.value); lookUp(e.target.value, e.target.selectionStart); }} onKeyDown={onKeyDown}
        onBlur={() => { wanted.current++; setMenu(null); }}
      />
      <div className="chat-bar">
        <IconButton icon="paperclip" title="Attach selection or current file" size="sm" onClick={attach} />
        <select className="chat-select" aria-label="Chat mode" value={p.mode} onChange={(e) => p.onMode?.(e.target.value as ChatMode)}>
          <option value="ask">Ask</option>
          <option value="edit" disabled={!p.onMode}>Edit</option>
          <option value="agent" disabled={!p.onMode}>Agent</option>
        </select>
        <button type="button" className="chat-model" onMouseDown={(e) => e.preventDefault()} aria-haspopup="dialog" aria-expanded={picking} title={p.model} onClick={() => setPicking(!picking)}>
          <bdi dir="ltr">{p.model === 'auto' ? 'Auto' : p.model.slice(p.model.indexOf('/') + 1)}</bdi> ▾
        </button>
        {p.onShowContext && <button type="button" className="chat-link" title="See exactly what will be sent" onClick={p.onShowContext}>Context</button>}
        <span className="chat-spacer" />
        {p.streaming
          ? <IconButton icon="stop" title="Stop" size="sm" onClick={p.onStop} />
          : <IconButton icon="run" title="Send" size="sm" disabled={!text.trim()} onClick={() => void send()} />}
      </div>
      {picking && <ModelPicker value={p.model} onPick={p.onModel} onClose={() => setPicking(false)} />}
    </div>
  );
}

/** The Ctrl+I box inside the editor. Plain DOM, created on demand, gone when closed: no listener stays behind. */
import type { editor } from 'monaco-editor';
import { EditorService } from '@/features/editor/service/EditorService';
import { useGroups } from '@/features/editor/service/groupsStore';
import { useLayout } from '@/state/layout.store';
import { notify } from '@/state/notifications.store';
import { chatServices, missingConsent } from '../chat/services';
import { isSecretPath } from '../security/secrets';
import { diffHunks, toLf } from './diff';
import { inlineMessages, replacementOf, selectedLines, type InlineTarget } from './inlineEdit';
import './inline.css';

let close: (() => void) | null = null;
const tell = (message: string): void => void notify({ kind: 'info', title: 'AI', message });

export async function openInlineChat(): Promise<void> {
  close?.();
  const group = useGroups.getState();
  const ed = EditorService.getEditorForGroup(group.focused);
  const model = ed?.getModel();
  const selection = ed?.getSelection();
  const active = group.groups[group.focused]?.active;
  if (!ed || !model || !selection || !active) return tell('Open a file in the editor first.');
  const path = EditorService.relativePath(active).replace(/\\/g, '/');
  const agent = chatServices().agent;
  if (!agent) return tell('Editing is not available here.');
  if (isSecretPath(path) || (await agent.host.aiIgnore())(path)) return tell('This file is not sent to AI providers.');
  if ((await missingConsent(chatServices())).length) {
    useLayout.getState().showToolWindow('ai-chat');
    return tell('Accept the chat providers in the AI Chat panel first.');
  }
  if (ed.getModel() !== model) return;

  const startLine = selection.startLineNumber;
  const endLine = selection.endColumn === 1 && selection.endLineNumber > startLine ? selection.endLineNumber - 1 : selection.endLineNumber;
  // A decoration follows the lines while the user types elsewhere.
  const marker = ed.createDecorationsCollection([{ range: { startLineNumber: startLine, startColumn: 1, endLineNumber: endLine, endColumn: model.getLineMaxColumn(endLine) }, options: { isWholeLine: true, className: 'kk-inline-range', stickiness: 0 } }]);
  let ctl: AbortController | null = null;

  const node = document.createElement('div');
  node.className = 'kk-inline';
  const input = document.createElement('input');
  input.dir = 'auto';
  input.placeholder = 'Describe the change (Enter), Esc to close';
  input.setAttribute('aria-label', 'Inline AI instruction');
  const status = document.createElement('div');
  status.setAttribute('role', 'status');
  const diff = document.createElement('pre');
  diff.dir = 'ltr';
  diff.hidden = true;
  const bar = document.createElement('div');
  const button = (label: string, run: () => void): HTMLButtonElement => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-sm';
    b.textContent = label;
    b.onclick = run;
    bar.appendChild(b);
    return b;
  };
  const widget: editor.IContentWidget = {
    getId: () => 'kk.ai.inline',
    getDomNode: () => node,
    getPosition: () => ({ position: { lineNumber: marker.getRange(0)?.startLineNumber ?? startLine, column: 1 }, preference: [1, 2] }),
  };
  let proposed: { original: string; next: string } | null = null;

  const done = (): void => {
    ctl?.abort();
    ed.removeContentWidget(widget);
    marker.clear();
    swap.dispose();
    close = null;
    ed.focus();
  };
  const accept = button('Accept', () => {
    const range = marker.getRange(0);
    if (!range || !proposed) return;
    const full = { startLineNumber: range.startLineNumber, startColumn: 1, endLineNumber: range.endLineNumber, endColumn: model.getLineMaxColumn(range.endLineNumber) };
    if (toLf(model.getValueInRange(full)) !== proposed.original) {
      status.textContent = 'These lines changed after the suggestion; nothing was written. Press Enter to ask again.';
      return;
    }
    ed.pushUndoStop();
    const ok = ed.executeEdits('ai-inline', [{ range: full, text: proposed.next }]);
    ed.pushUndoStop();
    if (ok) done();
    else status.textContent = 'This editor is read-only.';
  });
  const reject = button('Reject', () => done());
  const stop = button('Stop', () => ctl?.abort());
  const show = (state: 'idle' | 'busy' | 'review'): void => {
    accept.hidden = reject.hidden = state !== 'review';
    stop.hidden = state !== 'busy';
    diff.hidden = state !== 'review';
    ed.layoutContentWidget(widget);
  };

  const ask = async (): Promise<void> => {
    const instruction = input.value.trim();
    const range = marker.getRange(0);
    if (!instruction || !range) return;
    ctl?.abort();
    const mine = (ctl = new AbortController());
    proposed = null;
    status.textContent = 'Working…';
    show('busy');
    try {
      const target: InlineTarget = { path, language: model.getLanguageId(), text: toLf(model.getValue()), startLine: range.startLineNumber, endLine: range.endLineNumber };
      const original = selectedLines(target);
      const messages = inlineMessages(target, instruction, agent.style(path, target.text));
      let answer = '';
      for await (const c of chatServices().ai().provider.chat({ messages, model: 'auto' }, mine.signal)) {
        if (c.type === 'text') answer += c.text;
        else if (c.type === 'interrupted') throw new Error(c.message);
      }
      if (mine.signal.aborted) throw new Error('Stopped.');
      const next = replacementOf(answer, original);
      if (next === original) throw new Error('No change was suggested.');
      proposed = { original, next };
      const old = original.split('\n');
      diff.textContent = '';
      for (const h of diffHunks(original, next)) {
        for (const [kind, lines] of [['-', old.slice(h.aStart, h.aEnd)], ['+', h.lines]] as const) {
          for (const line of lines) {
            const row = document.createElement('div');
            row.dataset.kind = kind;
            row.textContent = `${kind} ${line}`;
            diff.appendChild(row);
          }
        }
      }
      status.textContent = '';
      show('review');
    } catch (e) {
      if (ctl !== mine) return;
      status.textContent = mine.signal.aborted ? 'Stopped.' : e instanceof Error ? e.message : String(e);
      show('idle');
    }
  };

  // The editor must not see keys typed into the box.
  node.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); done(); }
    else if (e.key === 'Enter' && e.target === input && !e.isComposing) { e.preventDefault(); void ask(); }
  });
  node.append(input, status, diff, bar);
  const swap = ed.onDidChangeModel(() => done());
  close = done;
  ed.addContentWidget(widget);
  show('idle');
  setTimeout(() => input.focus(), 0);
}

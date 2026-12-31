/** The AI Chat tool window (lazy chunk). */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { useSettings } from '@/state/settings.store';
import { useWorkspace } from '@/state/workspace.store';
import { Button } from '@/ui/Button';
import { IconButton } from '@/ui/IconButton';
import { directionOf } from './bidi';
import { ChatList } from './ChatList';
import { Composer } from './Composer';
import { ContextView } from './ContextView';
import { droppedRefs, suggest } from '../refs/suggest';
import { insideRoot } from '../refs/resolve';
import type { Mention } from '../refs/parse';
import type { ChatAttachment } from './types';
import { isSecretPath } from '../security/secrets';
import { useGroups } from '@/features/editor/service/groupsStore';
import { fileIndex } from '@/features/project/fileIndex';
import { aiEnabled } from '../general';
import { openSettings } from '@/features/settings/dialogStore';
import { MessageView, type MessageActions } from './MessageView';
import { ProvidersView } from './ProvidersView';
import { chatFontSize, FONT_SIZE_KEY } from './register';
import { chatServices, chatStore, missingConsent } from './services';
import { workspaceKey } from './storage';
import './chat.css';

type View = 'chat' | 'list' | 'providers' | 'context';

/** With the master switch off the panel loads nothing else and reads nothing. */
export default function ChatPanel() {
  const on = useSettings((s) => aiEnabled(s.values));
  if (on) return <Chat />;
  return (
    <div style={{ padding: 12 }}>
      <p>AI features are turned off.</p>
      <Button onClick={() => openSettings('AI ▸ General')}>Open AI settings</Button>
    </div>
  );
}

function Chat() {
  const store = chatStore();
  const doc = useStore(store, (s) => s.doc);
  const chats = useStore(store, (s) => s.chats);
  const streaming = useStore(store, (s) => s.streaming);
  const attachments = useStore(store, (s) => s.attachments);
  const needsConsent = useStore(store, (s) => s.needsConsent);
  const error = useStore(store, (s) => s.error);
  const root = useWorkspace((s) => s.root);
  const notes = useStore(store, (s) => s.notes);
  const includeActive = useStore(store, (s) => s.includeActive);
  const mode = useStore(store, (s) => s.mode);
  const injected = useStore(store, (s) => s.injected);
  const activePath = useGroups((s) => s.groups[s.focused]?.active);
  const activeRel = activePath ? insideRoot(activePath, root) ?? activePath : undefined;
  const [excluded, setExcluded] = useState<string>();
  // The chip must not promise a file that `.aiignore` keeps back.
  useEffect(() => {
    let live = true;
    void chatServices().host?.aiIgnore().then((ignored) => { if (live) setExcluded(activeRel && ignored(activeRel) ? activeRel : undefined); });
    return () => { live = false; };
  }, [activeRel]);
  const activeFile = includeActive && activeRel && activeRel !== excluded && !isSecretPath(activeRel) ? activeRel : undefined;
  const fontSize = chatFontSize(useSettings((s) => s.values[FONT_SIZE_KEY]));
  const [view, setView] = useState<View>('chat');
  const [problem, setProblem] = useState('');
  const [link, setLink] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);

  useEffect(() => { void store.getState().setWorkspace(workspaceKey(root)); }, [store, root]);

  // First use: show the consent page when no provider is switched on and accepted.
  useEffect(() => {
    let live = true;
    void (async () => {
      const s = chatServices();
      const [cfg, accepted, missing] = await Promise.all([s.ai().config(), s.consent(), missingConsent(s)]);
      if (!live) return;
      const usable = cfg.catalog.providers.some((p) => p.enabled && (p.id === 'local' || accepted.includes(p.id)));
      if (!usable || missing.length) setView('providers');
    })().catch((e: unknown) => { if (live) setProblem(e instanceof Error ? e.message : String(e)); });
    return () => { live = false; };
  }, []);

  useEffect(() => { if (needsConsent) setView('providers'); }, [needsConsent]);

  // Follow the answer only while the reader is at the bottom: no jumping while reading above.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [doc.messages, view]);
  useEffect(() => { atBottom.current = true; }, [doc.id]);

  const actions = useMemo<MessageActions>(() => ({
    regenerate: (id, model) => { atBottom.current = true; void store.getState().regenerate(id, model); },
    approve: (stepId, allow) => store.getState().approve(stepId, allow),
    review: (id, action, sel) => void store.getState().review(id, action, sel),
    fixErrors: (id) => { atBottom.current = true; void store.getState().fixErrors(id); },
    edit: (id, text) => { atBottom.current = true; void store.getState().editAndResend(id, text); },
    continueAnswer: (id) => void store.getState().continueAnswer(id),
    openLink: setLink,
    problem: setProblem,
  }), [store]);

  const saveDraft = useCallback((draft: string) => store.setState({ draft }), [store]);
  const history = useMemo(() => doc.messages.filter((m) => m.role === 'user').map((m) => m.content), [doc.messages]);
  const send = useCallback(async (text: string) => {
    atBottom.current = true;
    setProblem('');
    const sent = await store.getState().send(text);
    // From the chat list or the providers page: show the answer, or why nothing was sent.
    if (sent) setView('chat');
    else if (store.getState().needsConsent) setView('providers');
    return sent;
  }, [store]);

  const suggestions = useCallback(async (mention: Mention) => {
    const host = chatServices().host;
    return host ? suggest({ files: () => host.files(), searchSymbols: async (q) => (await host.searchSymbols?.(q)) ?? [] }, mention) : [];
  }, []);
  const dropText = useCallback((paths: string[]) => {
    const dropped = droppedRefs(paths, fileIndex.files(), (p) => insideRoot(p, root));
    if (dropped.refused) setProblem('Files outside the workspace and files that may contain secrets are not attached.');
    return dropped.text;
  }, [root]);

  const attachChecked = async (a: ChatAttachment): Promise<void> => {
    const ignored = await chatServices().host?.aiIgnore();
    if (ignored?.(a.label.replace(/( \(cut\))$/, '').replace(/:\d+-\d+$/, ''))) setProblem('This file is excluded by .aiignore and is not attached.');
    else store.getState().attach(a);
  };

  const show = (next: View): void => {
    setView(view === next ? 'chat' : next);
    if (next === 'list') void store.getState().refresh();
  };

  return (
    <div className="chat-panel" style={{ fontSize }}>
      <div className="chat-head">
        <span className="chat-title" dir={directionOf(doc.title)} title={doc.title}>{doc.title}</span>
        <IconButton icon="plus" title="New chat" size="sm" onClick={() => { store.getState().newChat(); setView('chat'); }} />
        <IconButton icon="history" title="Chats" size="sm" active={view === 'list'} onClick={() => show('list')} />
        <IconButton icon="settings" title="Providers and privacy" size="sm" active={view === 'providers'} onClick={() => show('providers')} />
      </div>
      {(problem || error) && (
        <div className="chat-warn" role="alert">
          <span dir="auto">{problem || error}</span>
          <Button size="sm" onClick={() => { setProblem(''); store.setState({ error: null }); }}>Dismiss</Button>
        </div>
      )}
      {link && (
        <div className="chat-warn" role="alertdialog" aria-label="Open link">
          <span>Open in your browser? <bdi dir="ltr">{link}</bdi></span>
          <Button size="sm" variant="primary" onClick={() => { void chatServices().openExternal(link).catch((e: unknown) => setProblem(String(e))); setLink(null); }}>Open</Button>
          <Button size="sm" onClick={() => setLink(null)}>Cancel</Button>
        </div>
      )}
      {view === 'providers' && <ProvidersView onLink={setLink} onDone={() => { store.setState({ needsConsent: false }); setView('chat'); }} />}
      {view === 'list' && <ChatList chats={chats} current={doc.id} onProblem={setProblem} onOpen={(id) => { void store.getState().open(id); setView('chat'); }} />}
      {view === 'chat' && (
        <div
          ref={scroller} className="chat-messages" role="log"
          onScroll={(e) => { const el = e.currentTarget; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
        >
          {!doc.messages.length && <div className="chat-empty">Ask a question about your code. <span dir="rtl" lang="fa">می‌توانید فارسی بنویسید.</span></div>}
          {doc.messages.map((m, i) => (
            <MessageView key={m.id} m={m} chatId={doc.id} busy={!!streaming} last={i === doc.messages.length - 1} actions={actions} />
          ))}
        </div>
      )}
      {view === 'context' && <ContextView onClose={() => setView('chat')} />}
      {notes.length > 0 && view === 'chat' && (
        <div className="chat-warn" role="status">
          {notes.map((n) => <div key={n} dir="auto">{n}</div>)}
          <button type="button" className="chat-link" onClick={() => store.setState({ notes: [] })}>Dismiss</button>
        </div>
      )}
      <Composer
        mode={mode} onMode={chatServices().agent ? (m) => store.getState().setMode(m) : undefined}
        activeFile={activeFile} onDropActive={() => store.getState().setIncludeActive(false)}
        suggest={suggestions} dropText={dropText} onShowContext={() => show('context')} injected={injected}
        model={doc.model} streaming={!!streaming} attachments={attachments} history={history} onSend={send}
        initialDraft={store.getState().draft} onDraft={saveDraft}
        onStop={() => store.getState().stop()} onModel={(m) => store.getState().setModel(m)}
        onAttach={(a) => void attachChecked(a)} onDetach={(id) => store.getState().detach(id)} onProblem={setProblem}
      />
    </div>
  );
}

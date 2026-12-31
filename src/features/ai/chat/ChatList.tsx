/** The conversations of this workspace: search, open, rename, delete, export. */
import { useState } from 'react';
import { platform } from '@/app/services';
import { IconButton } from '@/ui/IconButton';
import { directionOf, normalizeSearch } from './bidi';
import { chatServices, chatStore } from './services';
import { toMarkdown } from './store';
import type { ChatSummary } from './types';

export async function exportChat(id: string): Promise<void> {
  const { workspace, doc } = chatStore().getState();
  const chat = doc.id === id ? doc : await chatServices().storage.load(workspace, id);
  if (!chat) return;
  const path = await platform().dialog.saveAs({ defaultPath: `${chat.title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').trim() || 'chat'}.md` });
  if (path) await platform().fs.writeBytes(path, new TextEncoder().encode(toMarkdown(chat)));
}

export function ChatList({ chats, current, onOpen, onProblem }: { chats: ChatSummary[]; current: string; onOpen(id: string): void; onProblem(message: string): void }) {
  const [query, setQuery] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const q = normalizeSearch(query);
  const shown = q ? chats.filter((c) => normalizeSearch(`${c.title}\n${c.text}`).includes(q)) : chats;
  const rename = (): void => {
    if (!renaming) return;
    void chatStore().getState().rename(renaming.id, renaming.title);
    setRenaming(null);
  };
  return (
    <div className="chat-list">
      <input className="chat-input" autoFocus placeholder="Search chats" aria-label="Search chats" dir={query ? directionOf(query) : 'auto'} value={query} onChange={(e) => setQuery(e.target.value)} />
      {!shown.length && <div className="chat-meta chat-pad">{chats.length ? 'No match.' : 'No saved chats in this workspace.'}</div>}
      <ul>
        {shown.map((c) => (
          <li key={c.id} className="chat-list-item" aria-current={c.id === current}>
            {renaming?.id === c.id ? (
              <input
                className="chat-input" autoFocus aria-label="Chat title" dir={directionOf(renaming.title)} value={renaming.title}
                onChange={(e) => setRenaming({ id: c.id, title: e.target.value })} onBlur={rename}
                onKeyDown={(e) => { if (e.key === 'Enter') rename(); else if (e.key === 'Escape') setRenaming(null); }}
              />
            ) : (
              <button type="button" className="chat-list-title" dir={directionOf(c.title)} onClick={() => onOpen(c.id)}>{c.title || 'Untitled'}</button>
            )}
            {deleting === c.id ? (
              <span className="chat-row">
                <button type="button" className="chat-link chat-danger" onClick={() => { void chatStore().getState().remove(c.id); setDeleting(null); }}>Delete</button>
                <button type="button" className="chat-link" onClick={() => setDeleting(null)}>Keep</button>
              </span>
            ) : (
              <span className="chat-row">
                <IconButton icon="pencil" title="Rename" size="sm" onClick={() => setRenaming({ id: c.id, title: c.title })} />
                <IconButton icon="upload" title="Export to Markdown" size="sm" onClick={() => void exportChat(c.id).catch((e: unknown) => onProblem(e instanceof Error ? e.message : String(e)))} />
                <IconButton icon="trash" title="Delete" size="sm" onClick={() => setDeleting(c.id)} />
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

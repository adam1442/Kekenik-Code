/** The work behind `askAi` (lazy chunk): attach what the request is about, then ask. */
import { useWorkspace } from '@/state/workspace.store';
import { relatedByName } from '../project/awareness';
import { attachment, insideRoot, languageOf, type RefHost } from '../refs/resolve';
import { isSecretPath } from '../security/secrets';
import type { AskRequest } from './ask';
import { chatServices, chatStore } from './services';
import { workspaceKey } from './storage';
import type { ChatAttachment, ChatMsg } from './types';

const PROMPTS = {
  fix: ['Fix this problem. Explain the cause in one or two sentences, then show the corrected code.', 'این مشکل را رفع کن. علت را در یک یا دو جمله توضیح بده و بعد کد اصلاح‌شده را نشان بده.'],
  explain: ['Explain this and what causes it.', 'این مورد و علت آن را توضیح بده.'],
  explainCode: ['Explain this code.', 'این کد را توضیح بده.'],
  fixCode: ['Find and fix the problems in this code.', 'مشکل‌های این کد را پیدا و رفع کن.'],
} as const;

/** The language the user last wrote in. */
export const writesPersian = (messages: readonly ChatMsg[]): boolean => /[\u0600-\u06FF]/.test([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');

/** The first frame of a .NET stack trace that names a source file (paths may contain spaces). */
export function stackFrame(trace: string): { path: string; line: number } | undefined {
  const m = /\sin (.+?\.(?:cs|vb|fs|xaml)):line (\d+)/.exec(trace);
  return m ? { path: m[1]!, line: Number(m[2]) } : undefined;
}

export async function askAttachments(host: RefHost | undefined, r: AskRequest, root: string | undefined): Promise<{ attachments: ChatAttachment[]; notes: string[] }> {
  const attachments: ChatAttachment[] = [];
  const notes: string[] = [];
  if (!r.path && r.details) {
    const frame = stackFrame(r.details);
    if (frame) r = { ...r, ...frame };
  }
  const rel = r.path ? insideRoot(r.path, root) ?? r.path.replace(/\\/g, '/') : undefined;
  const ignored = host ? await host.aiIgnore() : () => false;
  const blocked = (p: string): boolean => isSecretPath(p) || ignored(p);
  if (r.details) attachments.push(attachment('error', r.label ?? 'Error details', r.details));
  if (rel && blocked(rel)) notes.push(`${rel} is excluded or may contain secrets and was not attached.`);
  else if (rel && r.code) {
    attachments.push(attachment('selection', `${rel}:${r.line ?? 1}-${r.endLine ?? r.line ?? 1}`, r.code, { language: languageOf(rel) }));
  } else if (rel && host) {
    const text = await host.read(rel);
    if (text !== null) {
      const lines = text.split(/\r?\n/);
      const from = r.line ? Math.max(1, r.line - 25) : 1;
      const to = r.line ? Math.min(lines.length, (r.endLine ?? r.line) + 25) : lines.length;
      attachments.push(attachment('file', r.line ? `${rel}:${from}-${to}` : rel, lines.slice(from - 1, to).join('\n'), { language: languageOf(rel) }));
      // A XAML problem usually needs the view model, and the other way round.
      const files = await host.files();
      for (const other of relatedByName(rel, files, /\.xaml$/i.test(rel) ? text : undefined).slice(0, 2)) {
        const body = blocked(other) ? null : await host.read(other);
        if (body !== null) attachments.push(attachment('file', other, body, { language: languageOf(other), auto: true }));
      }
    }
  }
  return { attachments, notes };
}

export async function runAsk(r: AskRequest): Promise<void> {
  const store = chatStore();
  const root = useWorkspace.getState().root;
  // Before attaching: opening another workspace's chats clears the composer.
  await store.getState().setWorkspace(workspaceKey(root));
  const found = await askAttachments(chatServices().host, r, root);
  for (const a of found.attachments) store.getState().attach(a);
  store.setState({ notes: found.notes });
  if (r.mode === 'add' || !found.attachments.length) return;

  const kind = r.details ? r.mode : r.mode === 'fix' ? 'fixCode' : 'explainCode';
  const prompt = PROMPTS[kind][writesPersian(store.getState().doc.messages) ? 1 : 0];
  const first = r.details?.split('\n')[0]?.slice(0, 300);
  const text = first ? `${prompt}\n\n${first}` : prompt;
  // What the request is about is attached already: the file that happens to be open is not added.
  store.getState().setIncludeActive(false);
  if (!(await store.getState().send(text))) {
    // Busy or consent missing: leave it in the composer.
    store.getState().setIncludeActive(true);
    store.setState({ draft: text, injected: { text, id: Date.now() } });
  }
}

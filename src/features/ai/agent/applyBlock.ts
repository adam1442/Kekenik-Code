/** "Apply" on a code block of an answer. A whole file becomes a diff directly; a fragment is merged by an edit turn. */
import { redact } from '../security/secrets';
import type { ApplyRequest } from '../chat/apply';
import type { ChatAttachment } from '../chat/types';
import type { ChangeSet } from './changes';
import type { AgentDeps } from './deps';
import { toLf } from './diff';
import { guardPath } from './guard';
import { EditSession } from './session';
import { parseEdits } from './textEdits';

export type ApplyPlan =
  | { kind: 'changes'; changes: ChangeSet }
  | { kind: 'merge'; prompt: string; attachments: ChatAttachment[] };

export function looksWhole(path: string, code: string, current: string): boolean {
  if (code.split('\n').length < current.split('\n').length * 0.6) return false;
  if (/\.cs$/i.test(path)) return /^\s*(using\s+[\w.=\s]+;|namespace\s)/m.test(code) && /\b(class|record|struct|interface|enum)\s/.test(code) && !/^\s*(\/\/|\/\*)\s*(\.\.\.|…)/m.test(code);
  if (/\.(xaml|csproj|props|targets)$/i.test(path)) return /^\s*(<\?xml[^>]*>\s*)?<(Window|UserControl|Page|ResourceDictionary|Application|Project)\b/.test(code) && !/<!--\s*(\.\.\.|…)/.test(code);
  return false;
}

export async function planApply(deps: AgentDeps, request: ApplyRequest): Promise<ApplyPlan> {
  const session = new EditSession(deps.host);
  const code = toLf(request.code);
  const parsed = parseEdits(code);
  if (parsed.ops.length || parsed.errors.length) {
    if (parsed.errors.length) throw new Error(parsed.errors.join(' '));
    for (const op of parsed.ops) await session.apply(op);
  } else {
    const hint = request.pathHint && /[^.]\.\w{1,12}$/.test(request.pathHint) ? request.pathHint : deps.activePath();
    if (!hint) throw new Error('Open the file this code belongs to first.');
    const path = await guardPath(deps.host, hint, true);
    const current = await session.current(path);
    const content = code.endsWith('\n') ? code : `${code}\n`;
    if (current === null) await session.apply({ kind: 'create', path, content });
    else if (looksWhole(path, code, current)) await session.apply({ kind: 'edit', path, search: current, replace: content });
    else {
      const attach = (kind: ChatAttachment['kind'], label: string, text: string, id: string): ChatAttachment => ({ id, kind, label, text: redact(text).text });
      return {
        kind: 'merge',
        prompt: `Apply the attached snippet to \`${path}\`. Change only what the snippet is about.`,
        attachments: [attach('file', path, current, 'apply-file'), attach('selection', `snippet for ${path}`, code, 'apply-snippet')],
      };
    }
  }
  const files = session.changes();
  if (!files.length) throw new Error('This code is already in the file.');
  return { kind: 'changes', changes: { files, round: 0 } };
}

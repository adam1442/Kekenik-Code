/**
 * Which paths a model may name. Lexical rules first, then the host resolves links (`realPath`) and the same rules are
 * applied to where the path really ends up. Pure apart from the two host calls.
 */
import { insideRoot } from '../refs/resolve';
import { isSecretPath } from '../security/secrets';

export class GuardError extends Error {}

const BLOCKED_DIR = /(^|\/)(\.git|\.vs|\.hg|\.svn)(\/|$)/i;
const NO_WRITE_DIR = /(^|\/)(bin|obj|node_modules)(\/|$)/i;
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;
/** Files that can run code (on build / open) or change what the tools do: the review shows a warning. */
const SENSITIVE = /(\.(csproj|vbproj|fsproj|vcxproj|proj|props|targets|sln|slnx|ps1|psm1|bat|cmd|sh|editorconfig|ruleset|tt)|(^|\/)(launchsettings\.json|tasks\.json|global\.json|nuget\.config|\.aiignore|\.gitattributes|packages\.config))$|(^|\/)\.(github|config)\//i;

export const isSensitivePath = (path: string): boolean => SENSITIVE.test(path);

/** A clean workspace-relative path, or a `GuardError` that says why not. */
export function lexicalPath(raw: unknown, root: string | undefined, write = false): string {
  if (!root) throw new GuardError('No folder is open.');
  if (typeof raw !== 'string' || !raw.trim()) throw new GuardError('A file path is required.');
  const rel = insideRoot(raw.trim(), root);
  const clean = rel?.split('/').filter((s) => s !== '' && s !== '.').join('/');
  const outside = `${raw} is outside the workspace.`;
  if (!clean) throw new GuardError(outside);
  for (const s of clean.split('/')) {
    // `:` = drive or NTFS stream; a trailing dot or space is silently dropped by Windows.
    // eslint-disable-next-line no-control-regex
    if (s === '..' || s === '~' || /[:\u0000-\u001f<>"|?*]/.test(s) || /[. ]$/.test(s) || DEVICE.test(s)) throw new GuardError(outside);
  }
  if (BLOCKED_DIR.test(clean)) throw new GuardError(`${clean} belongs to a tool folder and is not accessible.`);
  if (isSecretPath(clean)) throw new GuardError(`${clean} may contain secrets and is not accessible.`);
  if (write && NO_WRITE_DIR.test(clean)) throw new GuardError(`${clean} is build output or a dependency and is not edited.`);
  return clean;
}

export interface GuardHost {
  root(): string | undefined;
  /** Where `rel` really is after following links, relative to the real root; `null` = outside (or unresolvable). */
  realPath(rel: string): Promise<string | null>;
  aiIgnore(): Promise<(relativePath: string) => boolean>;
}

export async function guardPath(host: GuardHost, raw: unknown, write = false): Promise<string> {
  const rel = lexicalPath(raw, host.root(), write);
  const real = await host.realPath(rel);
  if (real === null) throw new GuardError(`${rel} leads outside the workspace.`);
  const target = real === rel ? rel : lexicalPath(real, host.root(), write);
  const ignored = await host.aiIgnore();
  if (ignored(rel) || ignored(target)) throw new GuardError(`${rel} is excluded by .aiignore.`);
  // The spelling on disk, when only the letter case differs.
  if (target.toLowerCase() === rel.toLowerCase()) return target;
  return rel;
}

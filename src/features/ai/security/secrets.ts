/**
 * What must never reach a provider. Two layers: files that are not attached at all (`isSecretPath`, `.aiignore`) and
 * values replaced inside everything that is sent (`redact`). Pure; every attachment and request goes through here.
 */

const SECRET_NAME =
  /^(\.env(\..+)?|.+\.env|secrets?\.json|\.?secrets\..+\.json|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|\.npmrc|\.netrc|\.git-credentials|.+\.(pfx|p12|pem|key|snk|cer|crt|jks|keystore|kdbx|publishsettings|pubxml\.user))$/i;
const SECRET_DIR = /(^|\/)(\.ssh|\.aws|\.azure|usersecrets|data\/secrets)(\/|$)/i;

export function isSecretPath(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  return SECRET_NAME.test(p.slice(p.lastIndexOf('/') + 1)) || SECRET_DIR.test(p);
}

/** gitignore syntax (comments, `!`, `*`, `**`, `?`, leading `/`, trailing `/`). Paths are relative to the workspace, any case. */
export function parseAiIgnore(text: string): (relativePath: string) => boolean {
  const rules: { re: RegExp; negate: boolean }[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    line = line.replace(/\\/g, '/');
    const dirOnly = line.endsWith('/');
    line = line.replace(/\/+$/, '');
    const anchored = line.includes('/');
    line = line.replace(/^\/+/, '');
    if (!line) continue;
    let re = '';
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (c === '*' && line[i + 1] === '*') {
        if (line[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
    rules.push({ re: new RegExp(`${anchored ? '^' : '(?:^|/)'}${re}${dirOnly ? '/' : '(?:/|$)'}`, 'i'), negate });
  }
  return (path) => {
    const p = path.replace(/\\/g, '/').replace(/^\.?\/+/, '');
    let ignored = false;
    for (const r of rules) if (r.re.test(p)) ignored = !r.negate;
    return ignored;
  };
}

export const REDACTED = '«redacted»';

const TOKENS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(sk-[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{30,}|csk-[A-Za-z0-9]{20,}|nvapi-[A-Za-z0-9_-]{20,})/g,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

/** Key names whose literal value is a credential. */
const KEY = String.raw`(?:password|passwd|pwd|secret|client_?secret|api_?key|access_?key|account_?key|shared_?access_?key|auth_?token|access_?token|refresh_?token|token|private_?key)`;
/** A whole connection string, recognised by its first server / account part. */
const CONNECTION = /(["'])((?:[^"'\r\n]*;)?\s*(?:Server|Data Source|Host|AccountName|DefaultEndpointsProtocol|Endpoint|mongodb(?:\+srv)?:\/\/|redis:\/\/|amqps?:\/\/|postgres(?:ql)?:\/\/)\s*(?:=|(?<=\/\/))[^"'\r\n]*)\1/gi;

/** Not a literal credential: markup extensions, placeholders, interpolation. */
const harmless = (v: string): boolean => v === REDACTED || /^(\{|\$\(|\$\{|%\w+%|<|\*+$|x+$)/i.test(v);

export interface Redacted {
  text: string;
  /** How many values were replaced. */
  count: number;
}

export function redact(input: string): Redacted {
  let count = 0;
  const hit = (): string => { count++; return REDACTED; };
  let text = input;
  for (const re of TOKENS) text = text.replace(re, hit);
  text = text.replace(CONNECTION, (all, q: string, v: string) => (/[;@]|:\/\//.test(v) && !harmless(v) ? `${q}${hit()}${q}` : all));
  // Unquoted connection string parts (ini, yaml, logs) and `key = value` pairs inside them.
  text = text.replace(/\b(Password|Pwd|AccountKey|SharedAccessKey|SharedAccessSignature)(=)([^;\s"'<>,)]{3,})(?=;)/gi,
    (all, k: string, eq: string, v: string) => (harmless(v) ? all : `${k}${eq}${hit()}`));
  // "ApiKey": "x" · apiKey = "x" · Password="x" · string token = @"x"
  text = text.replace(new RegExp(String.raw`(${KEY})(["']?\s*(?::|=|=>)\s*[@$]?)(["'])([^"'\r\n\s]{4,})\3`, 'gi'),
    (all, k: string, mid: string, q: string, v: string) => (harmless(v) || v.toLowerCase() === k.toLowerCase() ? all : `${k}${mid}${q}${hit()}${q}`));
  // <add key="ClearTextPassword" value="x" />
  text = text.replace(new RegExp(String.raw`((?:key|name)\s*=\s*"[^"]*${KEY}[^"]*"\s+value\s*=\s*")([^"]+)(")`, 'gi'),
    (all, a: string, v: string, b: string) => (harmless(v) ? all : `${a}${hit()}${b}`));
  text = text.replace(new RegExp(String.raw`(<(\w{0,60}${KEY})>)([^<\r\n]{4,})(</\2>)`, 'gi'),
    (all, open: string, _n: string, v: string, close: string) => (harmless(v) ? all : `${open}${hit()}${close}`));
  // .env / yaml style lines: API_KEY=abc123
  text = text.replace(new RegExp(String.raw`^([ \t]*(?:export[ \t]+)?[A-Z0-9_]*(?:PASSWORD|SECRET|API_?KEY|TOKEN)[ \t]*[=:][ \t]*)([^\s"'«;()]{6,})[ \t]*$`, 'gm'),
    (_all, a: string) => `${a}${hit()}`);
  text = text.replace(/(\b[a-z][a-z0-9+.-]{1,30}:\/\/[^\s:/@"']+:)([^\s@/"']+)(@)/gi, (all, a: string, v: string, b: string) => (harmless(v) ? all : `${a}${hit()}${b}`));
  text = text.replace(/(\b(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{16,})/g, (_all, a: string) => `${a}${hit()}`);
  return { text, count };
}

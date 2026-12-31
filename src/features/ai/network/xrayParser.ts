/**
 * Pure-TypeScript parser & validator for Xray share links (`vless://`, `vmess://`, `trojan://`, `ss://`),
 * subscription payloads (raw or base64), Xray JSON configs/outbounds, runtime config builder, and log sanitizer.
 *
 * Security invariants:
 * - Built configs only ever bind inbound on `127.0.0.1` (never `0.0.0.0`, never TUN).
 * - Raw share links, UUIDs, passwords, and REALITY keys are never emitted by `sanitizeXrayLog`.
 */
import type { ParsedXrayProfile, ParseLinksResult, XrayProfileSummary, XrayProtocol, XraySecurity, XrayTransport } from './types';

export const SUPPORTED_SCHEMES = ['vless', 'vmess', 'trojan', 'ss'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SUPPORTED_TRANSPORTS = new Set<XrayTransport>(['tcp', 'ws', 'grpc', 'httpupgrade', 'xhttp', 'kcp']);

const SUPPORTED_SS_CIPHERS = new Set([
  'aes-128-gcm',
  'aes-256-gcm',
  'chacha20-poly1305',
  'chacha20-ietf-poly1305',
  'xchacha20-poly1305',
  'xchacha20-ietf-poly1305',
  '2022-blake3-aes-128-gcm',
  '2022-blake3-aes-256-gcm',
  '2022-blake3-chacha20-poly1305',
  'none',
  'plain',
]);

const SUPPORTED_VMESS_CIPHERS = new Set(['auto', 'none', 'zero', 'aes-128-gcm', 'chacha20-poly1305']);

/** Decodes standard or URL-safe base64 (padded or unpadded) into UTF-8 text. Returns null on invalid input. */
export function decodeBase64Text(input: string): string | null {
  const cleaned = input.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned || !/^[A-Za-z0-9+/]+=*$/.test(cleaned)) return null;
  const rem = cleaned.length % 4;
  if (rem === 1) return null;
  const padded = rem === 0 ? cleaned : cleaned + '='.repeat(4 - rem);
  try {
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(padded, 'base64');
      return buf.toString('utf8');
    }
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function safeDecodeURIComponent(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parsePort(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 1 && raw <= 65535 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d{1,5}$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
  }
  return null;
}

function cleanHost(raw: string): string | null {
  let h = raw.trim();
  if (!h) return null;
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1).trim();
  if (!h || /[\s/?#@\\]/.test(h)) return null;
  return h;
}

function splitHostPort(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end < 0) return null;
    const host = cleanHost(trimmed.slice(0, end + 1));
    const rest = trimmed.slice(end + 1);
    if (!host || !rest.startsWith(':')) return null;
    const port = parsePort(rest.slice(1));
    return port ? { host, port } : null;
  }
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0 || idx === trimmed.length - 1) return null;
  const host = cleanHost(trimmed.slice(0, idx));
  const port = parsePort(trimmed.slice(idx + 1));
  if (!host || !port) return null;
  return { host, port };
}

function parseQuery(rawQuery: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (!rawQuery) return params;
  for (const pair of rawQuery.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq < 0) {
      params[safeDecodeURIComponent(pair).toLowerCase()] = '';
    } else {
      const k = safeDecodeURIComponent(pair.slice(0, eq)).trim().toLowerCase();
      const v = safeDecodeURIComponent(pair.slice(eq + 1)).trim();
      if (k) params[k] = v;
    }
  }
  return params;
}

function parseTransport(raw: string | undefined, fallback: XrayTransport = 'tcp'): XrayTransport | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'raw') return 'tcp';
  if (v === 'h2') return 'tcp';
  return SUPPORTED_TRANSPORTS.has(v as XrayTransport) ? (v as XrayTransport) : null;
}

function parseAlpn(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const list = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

function parseBool(raw: string | undefined): boolean | undefined {
  if (!raw) return undefined;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return undefined;
}

function parseSecurity(raw: string | undefined, fallback: XraySecurity = 'none'): XraySecurity | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return fallback;
  if (v === 'none' || v === 'false' || v === '0') return 'none';
  if (v === 'tls' || v === 'true' || v === '1') return 'tls';
  if (v === 'reality') return 'reality';
  return null;
}

function parseGrpcMode(raw: string | undefined): 'gun' | 'multi' | undefined {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'multi' || v === 'multimode') return 'multi';
  if (v === 'gun') return 'gun';
  return undefined;
}

function validateUuid(raw: string | undefined, label: string): string | null {
  const id = (raw ?? '').trim();
  if (!id) return `${label} link is missing a UUID.`;
  if (!UUID_RE.test(id)) return `${label} link has an invalid UUID format.`;
  return null;
}

function isPublicNonLocalHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === 'localhost' || h === '::1' || h === '[::1]') return false;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return false;
  const m172 = /^172\.(\d{1,3})\./.exec(h);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return false;
  if (/^f[cd][0-9a-f]{2}:/i.test(h) || /^fe[89ab][0-9a-f]:/i.test(h)) return false;
  return true;
}

export function parseVlessLink(raw: string): { profile: ParsedXrayProfile } | { error: string } {
  const body = raw.slice('vless://'.length);
  const hashIdx = body.indexOf('#');
  const name = hashIdx >= 0 ? safeDecodeURIComponent(body.slice(hashIdx + 1)).trim() : '';
  const withoutHash = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
  const qIdx = withoutHash.indexOf('?');
  const beforeQuery = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const query = parseQuery(qIdx >= 0 ? withoutHash.slice(qIdx + 1) : '');

  const atIdx = beforeQuery.indexOf('@');
  if (atIdx <= 0) return { error: 'VLESS link is missing user@host:port.' };
  const uuid = safeDecodeURIComponent(beforeQuery.slice(0, atIdx)).trim();
  const hp = splitHostPort(beforeQuery.slice(atIdx + 1));
  if (!hp) return { error: 'VLESS link has an invalid host or port.' };

  const uuidErr = validateUuid(uuid, 'VLESS');
  if (uuidErr) return { error: uuidErr };

  const security = parseSecurity(query.security, 'none');
  if (!security) return { error: `Unsupported VLESS security "${query.security}". Supported: tls, reality.` };

  const encryption = query.encryption || 'none';
  if (security === 'none' && encryption.toLowerCase() === 'none' && isPublicNonLocalHost(hp.host)) {
    return { error: 'Xray v26 rejects unencrypted VLESS (security=none, encryption=none) to public servers; use security=tls or security=reality.' };
  }

  const transport = parseTransport(query.type, 'tcp');
  if (!transport) return { error: `Unsupported VLESS transport "${query.type}". Supported: tcp, ws, grpc, httpupgrade, xhttp, kcp.` };

  if (security === 'reality' && !query.pbk) {
    return { error: 'VLESS REALITY link is missing the required "pbk" (public key) parameter.' };
  }

  const headerType = query.headertype?.toLowerCase() === 'http' ? 'http' : 'none';
  const profile: ParsedXrayProfile = {
    name: name || `${hp.host}:${hp.port}`,
    protocol: 'vless',
    host: hp.host,
    port: hp.port,
    uuid,
    encryption,
    flow: query.flow || undefined,
    transport,
    security,
    path: query.path || undefined,
    hostHeader: query.host || undefined,
    serviceName: query.servicename || undefined,
    grpcMode: transport === 'grpc' ? (parseGrpcMode(query.mode) ?? (headerType === 'http' ? 'multi' : 'gun')) : undefined,
    headerType,
    sni: query.sni || (security !== 'none' ? hp.host : undefined),
    fingerprint: query.fp || undefined,
    alpn: parseAlpn(query.alpn),
    // Note: allowInsecure is parsed for awareness but intentionally NOT emitted in Xray v26 runtime configs (removed in v26; TLS certs are always verified).
    allowInsecure: parseBool(query.allowinsecure),
    realityPbk: security === 'reality' ? query.pbk : undefined,
    realitySid: security === 'reality' ? query.sid || '' : undefined,
    realitySpx: security === 'reality' ? query.spx || undefined : undefined,
  };
  return { profile };
}

export function parseVmessLink(raw: string): { profile: ParsedXrayProfile } | { error: string } {
  const payload = raw.slice('vmess://'.length).trim();
  if (!payload) return { error: 'VMess link is empty.' };
  // Strip optional #fragment if a client appended one outside base64
  const hashIdx = payload.indexOf('#');
  const b64 = hashIdx >= 0 ? payload.slice(0, hashIdx) : payload;
  const decoded = decodeBase64Text(b64);
  if (!decoded) return { error: 'VMess link payload is not valid base64.' };

  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: 'VMess link JSON must be an object.' };
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return { error: 'VMess link payload is not valid JSON.' };
  }

  const host = typeof obj.add === 'string' ? cleanHost(obj.add) : null;
  const port = parsePort(obj.port);
  if (!host) return { error: 'VMess link is missing a valid server address ("add").' };
  if (!port) return { error: 'VMess link has an invalid server port ("port").' };

  const uuid = typeof obj.id === 'string' ? obj.id.trim() : '';
  const uuidErr = validateUuid(uuid, 'VMess');
  if (uuidErr) return { error: uuidErr };

  const alterId = obj.aid === undefined || obj.aid === '' ? 0 : Number(obj.aid);
  if (!Number.isInteger(alterId) || alterId < 0 || alterId > 65535) {
    return { error: 'VMess link has an invalid alterId ("aid").' };
  }

  const cipher = typeof obj.scy === 'string' && obj.scy.trim() ? obj.scy.trim().toLowerCase() : 'auto';
  if (!SUPPORTED_VMESS_CIPHERS.has(cipher)) {
    return { error: `Unsupported VMess cipher "${cipher}".` };
  }

  const transport = parseTransport(typeof obj.net === 'string' ? obj.net : undefined, 'tcp');
  if (!transport) {
    return { error: `Unsupported VMess transport "${String(obj.net)}". Supported: tcp, ws, grpc, httpupgrade, xhttp, kcp.` };
  }

  const security = parseSecurity(typeof obj.tls === 'string' ? obj.tls : undefined, 'none');
  if (!security) {
    return { error: `Unsupported VMess TLS mode "${String(obj.tls)}". Supported: none, tls, reality.` };
  }

  const pbk = typeof obj.pbk === 'string' ? obj.pbk.trim() : '';
  if (security === 'reality' && !pbk) {
    return { error: 'VMess REALITY link is missing the required "pbk" (public key) parameter.' };
  }

  const ps = typeof obj.ps === 'string' ? obj.ps.trim() : '';
  const hostHeader = typeof obj.host === 'string' && obj.host.trim() ? obj.host.trim() : undefined;
  const path = typeof obj.path === 'string' && obj.path.trim() ? obj.path.trim() : undefined;
  const sni = typeof obj.sni === 'string' && obj.sni.trim() ? obj.sni.trim() : security !== 'none' ? host : undefined;
  const fp = typeof obj.fp === 'string' && obj.fp.trim() ? obj.fp.trim() : undefined;
  const alpn = typeof obj.alpn === 'string' ? parseAlpn(obj.alpn) : undefined;
  const serviceName = typeof obj.serviceName === 'string' && obj.serviceName.trim()
    ? obj.serviceName.trim()
    : transport === 'grpc' && path && !path.startsWith('/')
      ? path
      : undefined;
  const rawType = typeof obj.type === 'string' ? obj.type.trim().toLowerCase() : '';
  const grpcMode = transport === 'grpc' ? (rawType === 'multi' ? 'multi' : 'gun') : undefined;
  const headerType = rawType === 'http' ? 'http' : 'none';
  const allowInsecure = typeof obj.allowInsecure === 'boolean'
    ? obj.allowInsecure
    : typeof obj.allowInsecure === 'string' || typeof obj.allowInsecure === 'number'
      ? parseBool(String(obj.allowInsecure))
      : undefined;

  const profile: ParsedXrayProfile = {
    name: ps || `${host}:${port}`,
    protocol: 'vmess',
    host,
    port,
    uuid,
    alterId,
    cipher,
    transport,
    security,
    path,
    hostHeader,
    serviceName,
    grpcMode,
    headerType,
    sni,
    fingerprint: fp,
    alpn,
    allowInsecure,
    realityPbk: security === 'reality' ? pbk : undefined,
    realitySid: security === 'reality' ? (typeof obj.sid === 'string' ? obj.sid.trim() : '') : undefined,
    realitySpx: security === 'reality' && typeof obj.spx === 'string' && obj.spx.trim() ? obj.spx.trim() : undefined,
  };
  return { profile };
}

export function parseTrojanLink(raw: string): { profile: ParsedXrayProfile } | { error: string } {
  const body = raw.slice('trojan://'.length);
  const hashIdx = body.indexOf('#');
  const name = hashIdx >= 0 ? safeDecodeURIComponent(body.slice(hashIdx + 1)).trim() : '';
  const withoutHash = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
  const qIdx = withoutHash.indexOf('?');
  const beforeQuery = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const query = parseQuery(qIdx >= 0 ? withoutHash.slice(qIdx + 1) : '');

  const atIdx = beforeQuery.lastIndexOf('@');
  if (atIdx <= 0) return { error: 'Trojan link is missing password@host:port.' };
  const password = safeDecodeURIComponent(beforeQuery.slice(0, atIdx)).trim();
  if (!password) return { error: 'Trojan link has an empty password.' };

  const hp = splitHostPort(beforeQuery.slice(atIdx + 1));
  if (!hp) return { error: 'Trojan link has an invalid host or port.' };

  const security = parseSecurity(query.security, 'tls');
  if (!security) return { error: `Unsupported Trojan security "${query.security}". Supported: tls, reality, none.` };

  const transport = parseTransport(query.type, 'tcp');
  if (!transport) return { error: `Unsupported Trojan transport "${query.type}". Supported: tcp, ws, grpc, httpupgrade, xhttp, kcp.` };

  if (security === 'reality' && !query.pbk) {
    return { error: 'Trojan REALITY link is missing the required "pbk" (public key) parameter.' };
  }

  const headerType = query.headertype?.toLowerCase() === 'http' ? 'http' : 'none';
  const profile: ParsedXrayProfile = {
    name: name || `${hp.host}:${hp.port}`,
    protocol: 'trojan',
    host: hp.host,
    port: hp.port,
    password,
    transport,
    security,
    path: query.path || undefined,
    hostHeader: query.host || undefined,
    serviceName: query.servicename || undefined,
    grpcMode: transport === 'grpc' ? (parseGrpcMode(query.mode) ?? (headerType === 'http' ? 'multi' : 'gun')) : undefined,
    headerType,
    sni: query.sni || query.peer || (security !== 'none' ? hp.host : undefined),
    fingerprint: query.fp || undefined,
    alpn: parseAlpn(query.alpn),
    allowInsecure: parseBool(query.allowinsecure),
    realityPbk: security === 'reality' ? query.pbk : undefined,
    realitySid: security === 'reality' ? query.sid || '' : undefined,
    realitySpx: security === 'reality' ? query.spx || undefined : undefined,
  };
  return { profile };
}

export function parseShadowsocksLink(raw: string): { profile: ParsedXrayProfile } | { error: string } {
  const body = raw.slice('ss://'.length);
  if (!body.trim()) return { error: 'Shadowsocks link is empty.' };

  const hashIdx = body.indexOf('#');
  const name = hashIdx >= 0 ? safeDecodeURIComponent(body.slice(hashIdx + 1)).trim() : '';
  const withoutHash = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
  const qIdx = withoutHash.indexOf('?');
  const mainPart = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const query = parseQuery(qIdx >= 0 ? withoutHash.slice(qIdx + 1) : '');

  if (query.plugin) {
    const pluginName = query.plugin.split(';')[0] || 'unknown';
    return {
      error: `Shadowsocks plugin "${pluginName}" is not supported by Built-in Xray. Use a plain Shadowsocks, VLESS, VMess, or Trojan profile.`,
    };
  }

  let method = '';
  let password = '';
  let host = '';
  let port = 0;

  const atIdx = mainPart.lastIndexOf('@');
  if (atIdx > 0) {
    // SIP002: ss://userinfo@host:port
    const userinfoRaw = safeDecodeURIComponent(mainPart.slice(0, atIdx));
    const hp = splitHostPort(mainPart.slice(atIdx + 1));
    if (!hp) return { error: 'Shadowsocks link has an invalid host or port.' };
    host = hp.host;
    port = hp.port;

    let userinfo = userinfoRaw;
    if (!userinfoRaw.includes(':')) {
      const dec = decodeBase64Text(userinfoRaw);
      if (!dec) return { error: 'Shadowsocks userinfo is not valid base64 or method:password.' };
      userinfo = dec;
    }
    const colon = userinfo.indexOf(':');
    if (colon <= 0) return { error: 'Shadowsocks userinfo must contain method:password.' };
    method = userinfo.slice(0, colon).trim().toLowerCase();
    password = userinfo.slice(colon + 1);
  } else {
    // Legacy format: ss://base64(method:password@host:port)
    const dec = decodeBase64Text(mainPart);
    if (!dec) return { error: 'Legacy Shadowsocks link is not valid base64.' };
    const at = dec.lastIndexOf('@');
    if (at <= 0) return { error: 'Legacy Shadowsocks payload is missing method:password@host:port.' };
    const userinfo = dec.slice(0, at);
    const colon = userinfo.indexOf(':');
    if (colon <= 0) return { error: 'Legacy Shadowsocks payload must contain method:password.' };
    method = userinfo.slice(0, colon).trim().toLowerCase();
    password = userinfo.slice(colon + 1);
    const hp = splitHostPort(dec.slice(at + 1));
    if (!hp) return { error: 'Legacy Shadowsocks payload has an invalid host or port.' };
    host = hp.host;
    port = hp.port;
  }

  if (!SUPPORTED_SS_CIPHERS.has(method)) {
    return { error: `Unsupported Shadowsocks cipher "${method}".` };
  }
  if (!password) {
    return { error: 'Shadowsocks link has an empty password.' };
  }

  const profile: ParsedXrayProfile = {
    name: name || `${host}:${port}`,
    protocol: 'shadowsocks',
    host,
    port,
    cipher: method,
    password,
    transport: 'tcp',
    security: 'none',
  };
  return { profile };
}

/** Parses one proxy share URI (`vless://`, `vmess://`, `trojan://`, `ss://`). */
export function parseXrayLink(rawLink: string): { profile: ParsedXrayProfile } | { error: string } {
  const trimmed = rawLink.trim();
  if (!trimmed) return { error: 'Empty proxy link.' };
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) {
    return { error: 'Input does not start with a supported proxy URI (vless://, vmess://, trojan://, ss://).' };
  }
  const scheme = schemeMatch[1].toLowerCase();
  switch (scheme) {
    case 'vless':
      return parseVlessLink(trimmed);
    case 'vmess':
      return parseVmessLink(trimmed);
    case 'trojan':
      return parseTrojanLink(trimmed);
    case 'ss':
      return parseShadowsocksLink(trimmed);
    default:
      return {
        error: `Unsupported protocol "${scheme}://". Built-in Xray supports vless://, vmess://, trojan://, and ss:// links.`,
      };
  }
}

/** Parses multi-line proxy links or a base64-encoded subscription body. */
export function parseSubscriptionText(rawText: string): ParseLinksResult {
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return { profiles: [], errors: ['Subscription content is empty.'] };

  // Detect base64-encoded subscription payload when it does not directly contain URI schemes
  let text = trimmed;
  const looksLikeUriList = /^(vless|vmess|trojan|ss|hysteria2?|hy2|tuic|wireguard|wg|ssr):\/\//im.test(trimmed);
  if (!looksLikeUriList && /^[A-Za-z0-9+/_=\s-]+$/.test(trimmed)) {
    const decoded = decodeBase64Text(trimmed);
    if (decoded && /(vless|vmess|trojan|ss):\/\//i.test(decoded)) {
      text = decoded;
    } else if (decoded) {
      return {
        profiles: [],
        errors: ['Decoded subscription did not contain any supported proxy links (vless://, vmess://, trojan://, ss://).'],
      };
    } else {
      return { profiles: [], errors: ['Input is neither valid proxy links nor valid base64 subscription text.'] };
    }
  }

  const profiles: ParsedXrayProfile[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const res = parseXrayLink(line);
    if ('profile' in res) profiles.push(res.profile);
    else errors.push(`Line ${i + 1}: ${res.error}`);
  }
  if (profiles.length === 0 && errors.length === 0) {
    errors.push('No proxy links were found in the subscription.');
  }
  return { profiles, errors };
}

function parseJsonOutbound(obj: Record<string, unknown>, index: number): { profile: ParsedXrayProfile } | { error: string } {
  const proto = typeof obj.protocol === 'string' ? obj.protocol.trim().toLowerCase() : '';
  const settings = obj.settings && typeof obj.settings === 'object' ? (obj.settings as Record<string, unknown>) : null;
  if (!settings) return { error: `Outbound #${index + 1} is missing "settings".` };

  const stream = obj.streamSettings && typeof obj.streamSettings === 'object' ? (obj.streamSettings as Record<string, unknown>) : {};
  const transport = parseTransport(typeof stream.network === 'string' ? stream.network : 'tcp', 'tcp');
  if (!transport) return { error: `Outbound #${index + 1} uses unsupported transport "${String(stream.network)}".` };
  const security = parseSecurity(typeof stream.security === 'string' ? stream.security : 'none', 'none');
  if (!security) return { error: `Outbound #${index + 1} uses unsupported security "${String(stream.security)}".` };

  const ws = stream.wsSettings && typeof stream.wsSettings === 'object' ? (stream.wsSettings as Record<string, unknown>) : undefined;
  const wsHeaders = ws?.headers && typeof ws.headers === 'object' ? (ws.headers as Record<string, unknown>) : undefined;
  const grpc = stream.grpcSettings && typeof stream.grpcSettings === 'object' ? (stream.grpcSettings as Record<string, unknown>) : undefined;
  const tls = stream.tlsSettings && typeof stream.tlsSettings === 'object' ? (stream.tlsSettings as Record<string, unknown>) : undefined;
  const reality = stream.realitySettings && typeof stream.realitySettings === 'object' ? (stream.realitySettings as Record<string, unknown>) : undefined;

  const nextName = (host: string, port: number): string => {
    const tag = typeof obj.tag === 'string' && obj.tag.trim() ? obj.tag.trim() : '';
    return tag && !/^proxy$/i.test(tag) ? tag : `${proto}://${host}:${port}`;
  };

  if (proto === 'vless' || proto === 'vmess') {
    // Support both Xray v26 flat settings ({ address, port, id }) and legacy vnext ([{ address, port, users: [...] }])
    const vnext = Array.isArray(settings.vnext) ? (settings.vnext[0] as Record<string, unknown> | undefined) : undefined;
    const src = vnext ?? settings;
    const users = Array.isArray(vnext?.users) ? (vnext.users[0] as Record<string, unknown> | undefined) : undefined;
    const userSrc = users ?? settings;
    const host = typeof src.address === 'string' ? cleanHost(src.address) : null;
    const port = parsePort(src.port);
    if (!host || !port) return { error: `Outbound #${index + 1} (${proto}) has an invalid address or port.` };
    const uuid = typeof userSrc.id === 'string' ? userSrc.id.trim() : '';
    const uuidErr = validateUuid(uuid, `Outbound #${index + 1} (${proto})`);
    if (uuidErr) return { error: uuidErr };

    const pbk = typeof reality?.publicKey === 'string' ? reality.publicKey.trim() : '';
    if (security === 'reality' && !pbk) {
      return { error: `Outbound #${index + 1} (${proto}) uses REALITY without realitySettings.publicKey.` };
    }

    return {
      profile: {
        name: nextName(host, port),
        protocol: proto,
        host,
        port,
        uuid,
        encryption: proto === 'vless' ? (typeof userSrc.encryption === 'string' ? userSrc.encryption : 'none') : undefined,
        flow: proto === 'vless' && typeof userSrc.flow === 'string' && userSrc.flow ? userSrc.flow : undefined,
        alterId: proto === 'vmess' ? (typeof userSrc.alterId === 'number' ? userSrc.alterId : 0) : undefined,
        cipher: proto === 'vmess' ? (typeof userSrc.security === 'string' ? userSrc.security : 'auto') : undefined,
        transport,
        security,
        path: typeof ws?.path === 'string' ? ws.path : undefined,
        hostHeader: typeof ws?.host === 'string' ? ws.host : typeof wsHeaders?.Host === 'string' ? wsHeaders.Host : typeof wsHeaders?.host === 'string' ? wsHeaders.host : undefined,
        serviceName: typeof grpc?.serviceName === 'string' ? grpc.serviceName : undefined,
        grpcMode: transport === 'grpc' ? (grpc?.multiMode === true ? 'multi' : 'gun') : undefined,
        sni: typeof tls?.serverName === 'string'
          ? tls.serverName
          : typeof reality?.serverName === 'string'
            ? reality.serverName
            : security !== 'none'
              ? host
              : undefined,
        fingerprint: typeof tls?.fingerprint === 'string'
          ? tls.fingerprint
          : typeof reality?.fingerprint === 'string'
            ? reality.fingerprint
            : undefined,
        allowInsecure: typeof tls?.allowInsecure === 'boolean' ? tls.allowInsecure : undefined,
        realityPbk: security === 'reality' ? pbk : undefined,
        realitySid: security === 'reality' ? (typeof reality?.shortId === 'string' ? reality.shortId : '') : undefined,
        realitySpx: security === 'reality' && typeof reality?.spiderX === 'string' ? reality.spiderX : undefined,
      },
    };
  }

  if (proto === 'trojan' || proto === 'shadowsocks') {
    // Support both Xray v26 flat settings ({ address, port, password }) and legacy servers ([{ ... }])
    const servers = Array.isArray(settings.servers) ? (settings.servers[0] as Record<string, unknown> | undefined) : undefined;
    const src = servers ?? settings;
    const host = typeof src.address === 'string' ? cleanHost(src.address) : null;
    const port = parsePort(src.port);
    const password = typeof src.password === 'string' ? src.password : '';
    if (!host || !port) return { error: `Outbound #${index + 1} (${proto}) has an invalid address or port.` };
    if (!password) return { error: `Outbound #${index + 1} (${proto}) has an empty password.` };
    if (proto === 'shadowsocks') {
      const method = typeof src.method === 'string' ? src.method.trim().toLowerCase() : '';
      if (!SUPPORTED_SS_CIPHERS.has(method)) {
        return { error: `Outbound #${index + 1} (shadowsocks) uses unsupported cipher "${method}".` };
      }
      return {
        profile: {
          name: nextName(host, port),
          protocol: 'shadowsocks',
          host,
          port,
          cipher: method,
          password,
          transport: 'tcp',
          security: 'none',
        },
      };
    }
    const pbk = typeof reality?.publicKey === 'string' ? reality.publicKey.trim() : '';
    if (security === 'reality' && !pbk) {
      return { error: `Outbound #${index + 1} (trojan) uses REALITY without realitySettings.publicKey.` };
    }
    return {
      profile: {
        name: nextName(host, port),
        protocol: 'trojan',
        host,
        port,
        password,
        transport,
        security,
        path: typeof ws?.path === 'string' ? ws.path : undefined,
        hostHeader: typeof ws?.host === 'string' ? ws.host : typeof wsHeaders?.Host === 'string' ? wsHeaders.Host : typeof wsHeaders?.host === 'string' ? wsHeaders.host : undefined,
        serviceName: typeof grpc?.serviceName === 'string' ? grpc.serviceName : undefined,
        grpcMode: transport === 'grpc' ? (grpc?.multiMode === true ? 'multi' : 'gun') : undefined,
        sni: typeof tls?.serverName === 'string'
          ? tls.serverName
          : typeof reality?.serverName === 'string'
            ? reality.serverName
            : security !== 'none'
              ? host
              : undefined,
      },
    };
  }

  return { error: `Outbound #${index + 1} uses unsupported protocol "${proto || 'unknown'}". Supported: vless, vmess, trojan, shadowsocks.` };
}

/** Parses a full Xray JSON config, an array of outbounds, or a single outbound JSON object. */
export function parseXrayJson(rawJson: string, fallbackName?: string): ParseLinksResult {
  const trimmed = rawJson.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return { profiles: [], errors: ['Xray JSON input is empty.'] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return { profiles: [], errors: [`Invalid JSON: ${e instanceof Error ? e.message : String(e)}`] };
  }

  let outbounds: Record<string, unknown>[] = [];
  if (Array.isArray(parsed)) {
    outbounds = parsed.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x));
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.outbounds)) {
      outbounds = obj.outbounds.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x));
    } else if (typeof obj.protocol === 'string') {
      outbounds = [obj];
    } else {
      return { profiles: [], errors: ['JSON must be an Xray config with "outbounds", an array of outbounds, or a single outbound object.'] };
    }
  } else {
    return { profiles: [], errors: ['Xray JSON must be a JSON object or array.'] };
  }

  if (outbounds.length === 0) {
    return { profiles: [], errors: ['Xray JSON contains no outbounds.'] };
  }

  // Skip standard helper outbounds (freedom / blackhole / dns) when real proxy outbounds exist
  const helperProtos = new Set(['freedom', 'blackhole', 'dns', 'loopback']);
  const profiles: ParsedXrayProfile[] = [];
  const errors: string[] = [];

  for (let i = 0; i < outbounds.length; i++) {
    const proto = typeof outbounds[i].protocol === 'string' ? (outbounds[i].protocol as string).toLowerCase() : '';
    if (helperProtos.has(proto)) continue;
    const res = parseJsonOutbound(outbounds[i], i);
    if ('profile' in res) {
      if (fallbackName && profiles.length === 0 && outbounds.length === 1) {
        res.profile.name = fallbackName;
      }
      profiles.push(res.profile);
    } else {
      errors.push(res.error);
    }
  }

  if (profiles.length === 0 && errors.length === 0) {
    errors.push('Xray JSON only contains direct/block helper outbounds (freedom/blackhole); no proxy outbound was found.');
  }
  return { profiles, errors };
}

/** Builds a hardened Xray runtime config JSON with inbound strictly bound to `127.0.0.1:<port>`. */
export function buildXrayRuntimeConfig(profile: ParsedXrayProfile, localHttpPort: number): Record<string, unknown> {
  const streamSettings: Record<string, unknown> = {
    network: profile.transport,
    security: profile.security === 'none' ? '' : profile.security,
  };

  if (profile.transport === 'ws') {
    // Use `wsSettings.host` (Xray v26; `wsSettings.headers.Host` is deprecated).
    streamSettings.wsSettings = {
      path: profile.path || '/',
      ...(profile.hostHeader ? { host: profile.hostHeader } : {}),
    };
  } else if (profile.transport === 'grpc') {
    streamSettings.grpcSettings = {
      serviceName: profile.serviceName || '',
      multiMode: profile.grpcMode === 'multi',
    };
  } else if (profile.transport === 'httpupgrade') {
    streamSettings.httpupgradeSettings = {
      path: profile.path || '/',
      ...(profile.hostHeader ? { host: profile.hostHeader } : {}),
    };
  } else if (profile.transport === 'xhttp') {
    streamSettings.xhttpSettings = {
      path: profile.path || '/',
      ...(profile.hostHeader ? { host: profile.hostHeader } : {}),
    };
  } else if (profile.transport === 'tcp' && profile.headerType === 'http') {
    streamSettings.tcpSettings = {
      header: {
        type: 'http',
        request: {
          headers: profile.hostHeader ? { Host: [profile.hostHeader] } : {},
        },
      },
    };
  }

  if (profile.security === 'tls') {
    // Do not emit `allowInsecure` (removed in Xray v26.12.31; certificates are always verified).
    streamSettings.tlsSettings = {
      serverName: profile.sni || profile.host,
      ...(profile.fingerprint ? { fingerprint: profile.fingerprint } : {}),
      ...(profile.alpn?.length ? { alpn: profile.alpn } : {}),
    };
  } else if (profile.security === 'reality') {
    streamSettings.realitySettings = {
      show: false,
      serverName: profile.sni || profile.host,
      fingerprint: profile.fingerprint || 'chrome',
      publicKey: profile.realityPbk || '',
      shortId: profile.realitySid || '',
      ...(profile.realitySpx ? { spiderX: profile.realitySpx } : {}),
    };
  }

  // Xray v26.12.31 requires flat outbound `settings` (legacy `vnext` / `servers` were removed).
  let outbound: Record<string, unknown>;
  if (profile.protocol === 'vless') {
    outbound = {
      tag: 'proxy',
      protocol: 'vless',
      settings: {
        address: profile.host,
        port: profile.port,
        id: profile.uuid,
        encryption: profile.encryption || 'none',
        ...(profile.flow ? { flow: profile.flow } : {}),
      },
      streamSettings,
    };
  } else if (profile.protocol === 'vmess') {
    outbound = {
      tag: 'proxy',
      protocol: 'vmess',
      settings: {
        address: profile.host,
        port: profile.port,
        id: profile.uuid,
        security: profile.cipher || 'auto',
      },
      streamSettings,
    };
  } else if (profile.protocol === 'trojan') {
    outbound = {
      tag: 'proxy',
      protocol: 'trojan',
      settings: {
        address: profile.host,
        port: profile.port,
        password: profile.password,
      },
      streamSettings,
    };
  } else {
    outbound = {
      tag: 'proxy',
      protocol: 'shadowsocks',
      settings: {
        address: profile.host,
        port: profile.port,
        method: profile.cipher || 'aes-256-gcm',
        password: profile.password,
      },
      streamSettings,
    };
  }

  return {
    log: { loglevel: 'warning' },
    inbounds: [
      {
        tag: 'ai-http-in',
        listen: '127.0.0.1',
        port: localHttpPort,
        protocol: 'http',
        sniffing: { enabled: false },
        settings: { timeout: 0 },
      },
    ],
    outbounds: [outbound],
  };
}

/** Converts a parsed profile to non-secret display metadata (never includes UUID, password, or REALITY keys). */
export function toProfileSummary(
  id: string,
  profile: ParsedXrayProfile,
  source: XrayProfileSummary['source'] = 'link',
): XrayProfileSummary {
  return {
    id,
    name: profile.name,
    protocol: profile.protocol as XrayProtocol,
    host: profile.host,
    port: profile.port,
    transport: profile.transport,
    security: profile.security,
    source,
  };
}

const URI_SECRET_RE = /\b(?:vless|vmess|trojan|ss|ssr|hysteria2?|hy2|tuic):\/\/[^\s"'<>]+/gi;
const UUID_SECRET_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const KV_SECRET_RE = /\b(password|passwd|pbk|publicKey|privateKey|shortId|sid|uuid|token|secret|authorization|api[-_]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;&"']+)/gi;

/** Redacts proxy URIs, UUIDs, and credentials from Xray process logs before storage or display. */
export function sanitizeXrayLog(line: string): string {
  return line
    .replace(URI_SECRET_RE, '<redacted-uri>')
    .replace(UUID_SECRET_RE, '<redacted-uuid>')
    .replace(KV_SECRET_RE, '$1$2<redacted>');
}

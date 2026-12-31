// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  buildXrayRuntimeConfig,
  decodeBase64Text,
  parseSubscriptionText,
  parseXrayJson,
  parseXrayLink,
  sanitizeXrayLog,
  toProfileSummary,
} from '../xrayParser';

const UUID = '11111111-2222-3333-4444-555555555555';
const PBK = '6vA8nQ9yP2kL5mR7tU1wX3zB4cD6eF8gH0iJ2kL4mN6';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const b64UrlNoPad = (s: string) => b64(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('Xray share link parser', () => {
  it('parses vless:// with REALITY + tcp + vision flow', () => {
    const uri = `vless://${UUID}@edge.example.com:443?encryption=none&security=reality&sni=www.cloudflare.com&fp=chrome&pbk=${PBK}&sid=a1b2&spx=%2F&flow=xtls-rprx-vision&type=tcp#Germany%20REALITY`;
    const res = parseXrayLink(uri);
    expect('profile' in res).toBe(true);
    if (!('profile' in res)) return;
    expect(res.profile).toMatchObject({
      name: 'Germany REALITY',
      protocol: 'vless',
      host: 'edge.example.com',
      port: 443,
      uuid: UUID,
      encryption: 'none',
      flow: 'xtls-rprx-vision',
      transport: 'tcp',
      security: 'reality',
      sni: 'www.cloudflare.com',
      fingerprint: 'chrome',
      realityPbk: PBK,
      realitySid: 'a1b2',
      realitySpx: '/',
    });
    const summary = toProfileSummary('p1', res.profile);
    expect(summary).toEqual({
      id: 'p1',
      name: 'Germany REALITY',
      protocol: 'vless',
      host: 'edge.example.com',
      port: 443,
      transport: 'tcp',
      security: 'reality',
      source: 'link',
    });
    expect(JSON.stringify(summary)).not.toContain(UUID);
    expect(JSON.stringify(summary)).not.toContain(PBK);
  });

  it('parses vless:// with TLS + ws and IPv6 host', () => {
    const uri = `vless://${UUID}@[2001:db8::1]:8443?security=tls&type=ws&path=%2Fws&host=cdn.example.com&alpn=h2,http/1.1#WS%20Node`;
    const res = parseXrayLink(uri);
    expect('profile' in res).toBe(true);
    if (!('profile' in res)) return;
    expect(res.profile).toMatchObject({
      name: 'WS Node',
      protocol: 'vless',
      host: '2001:db8::1',
      port: 8443,
      transport: 'ws',
      security: 'tls',
      path: '/ws',
      hostHeader: 'cdn.example.com',
      alpn: ['h2', 'http/1.1'],
    });
  });

  it('parses vless:// with gRPC multi-mode', () => {
    const uri = `vless://${UUID}@grpc.example.com:443?security=tls&type=grpc&serviceName=mygrpc&mode=multi&fp=firefox#GRPC`;
    const res = parseXrayLink(uri);
    expect('profile' in res).toBe(true);
    if (!('profile' in res)) return;
    expect(res.profile).toMatchObject({
      transport: 'grpc',
      serviceName: 'mygrpc',
      grpcMode: 'multi',
      security: 'tls',
      fingerprint: 'firefox',
    });
  });

  it('parses vmess:// (standard base64 and URL-safe unpadded base64, ws & grpc & reality)', () => {
    const wsJson = JSON.stringify({
      v: '2',
      ps: 'VMess WS',
      add: 'vmess.example.com',
      port: '443',
      id: UUID,
      aid: '0',
      scy: 'auto',
      net: 'ws',
      host: 'front.example.com',
      path: '/ray',
      tls: 'tls',
      sni: 'front.example.com',
    });
    const res1 = parseXrayLink(`vmess://${b64(wsJson)}`);
    expect('profile' in res1).toBe(true);
    if (!('profile' in res1)) return;
    expect(res1.profile).toMatchObject({
      name: 'VMess WS',
      protocol: 'vmess',
      host: 'vmess.example.com',
      port: 443,
      uuid: UUID,
      alterId: 0,
      cipher: 'auto',
      transport: 'ws',
      security: 'tls',
      path: '/ray',
      hostHeader: 'front.example.com',
    });

    const grpcJson = JSON.stringify({
      ps: 'VMess gRPC',
      add: 'g.example.com',
      port: 2053,
      id: UUID,
      net: 'grpc',
      path: 'svc-name',
      type: 'multi',
      tls: 'reality',
      pbk: PBK,
      sid: '01',
    });
    const res2 = parseXrayLink(`vmess://${b64UrlNoPad(grpcJson)}`);
    expect('profile' in res2).toBe(true);
    if (!('profile' in res2)) return;
    expect(res2.profile).toMatchObject({
      protocol: 'vmess',
      transport: 'grpc',
      serviceName: 'svc-name',
      grpcMode: 'multi',
      security: 'reality',
      realityPbk: PBK,
      realitySid: '01',
    });
  });

  it('parses trojan:// with TLS, REALITY, ws, and grpc', () => {
    const tlsRes = parseXrayLink('trojan://p%40ss%3Aword@tr.example.com:443?security=tls&type=ws&path=%2Ftrojan&sni=tr.example.com#Trojan%20WS');
    expect('profile' in tlsRes).toBe(true);
    if (!('profile' in tlsRes)) return;
    expect(tlsRes.profile).toMatchObject({
      name: 'Trojan WS',
      protocol: 'trojan',
      host: 'tr.example.com',
      port: 443,
      password: 'p@ss:word',
      transport: 'ws',
      security: 'tls',
      path: '/trojan',
      sni: 'tr.example.com',
    });

    const realityRes = parseXrayLink(`trojan://secret@tr2.example.com:443?security=reality&pbk=${PBK}&sid=ff&type=grpc&serviceName=tgrpc`);
    expect('profile' in realityRes).toBe(true);
    if (!('profile' in realityRes)) return;
    expect(realityRes.profile).toMatchObject({
      protocol: 'trojan',
      security: 'reality',
      realityPbk: PBK,
      realitySid: 'ff',
      transport: 'grpc',
      serviceName: 'tgrpc',
    });
  });

  it('parses ss:// in both SIP002 (base64 & plain userinfo) and legacy base64 forms', () => {
    const sip002 = parseXrayLink(`ss://${b64('aes-256-gcm:myPass123')}@198.51.100.10:8388#SS%20SIP002`);
    expect('profile' in sip002).toBe(true);
    if (!('profile' in sip002)) return;
    expect(sip002.profile).toMatchObject({
      name: 'SS SIP002',
      protocol: 'shadowsocks',
      host: '198.51.100.10',
      port: 8388,
      cipher: 'aes-256-gcm',
      password: 'myPass123',
    });

    const legacy = parseXrayLink(`ss://${b64UrlNoPad('chacha20-ietf-poly1305:pass:with:colon@ss.example.com:443')}#Legacy%20SS`);
    expect('profile' in legacy).toBe(true);
    if (!('profile' in legacy)) return;
    expect(legacy.profile).toMatchObject({
      name: 'Legacy SS',
      protocol: 'shadowsocks',
      host: 'ss.example.com',
      port: 443,
      cipher: 'chacha20-ietf-poly1305',
      password: 'pass:with:colon',
    });
  });

  it('returns clear errors for invalid, malformed, and unsupported inputs', () => {
    const badCases: [string, RegExp][] = [
      ['', /empty/i],
      ['not-a-uri', /does not start with a supported proxy URI/i],
      ['hysteria2://abc@example.com:443', /Unsupported protocol "hysteria2:\/\/"/i],
      ['tuic://abc@example.com:443', /Unsupported protocol "tuic:\/\/"/i],
      ['ssr://abcdef', /Unsupported protocol "ssr:\/\/"/i],
      ['vless://not-a-uuid@example.com:443', /invalid UUID/i],
      ['vless://11111111-2222-3333-4444-555555555555@example.com:99999', /invalid host or port/i],
      [`vless://${UUID}@example.com:443?security=reality`, /missing the required "pbk"/i],
      [`vless://${UUID}@example.com:443?security=none`, /rejects unencrypted VLESS/i],
      [`vless://${UUID}@example.com:443?security=xtls`, /Unsupported VLESS security/i],
      [`vless://${UUID}@example.com:443?security=tls&type=quic`, /Unsupported VLESS transport/i],
      ['vmess://!!!not_base64!!!', /not valid base64/i],
      [`vmess://${b64('{broken json')}`, /not valid JSON/i],
      [`vmess://${b64(JSON.stringify({ add: 'a.com', port: 443, id: 'bad' }))}`, /invalid UUID/i],
      [`vmess://${b64(JSON.stringify({ port: 443, id: UUID }))}`, /missing a valid server address/i],
      [`vmess://${b64(JSON.stringify({ add: 'a.com', port: 443, id: UUID, scy: 'rot13' }))}`, /Unsupported VMess cipher/i],
      ['trojan://@example.com:443', /empty password|missing password/i],
      ['trojan://secret@example.com:0', /invalid host or port/i],
      ['trojan://secret@example.com:443?security=reality', /missing the required "pbk"/i],
      [`ss://${b64('aes-256-gcm:pass')}@1.2.3.4:8388?plugin=obfs-local%3Bobfs%3Dhttp`, /plugin "obfs-local" is not supported/i],
      [`ss://${b64('rc4-md5:pass')}@1.2.3.4:8388`, /Unsupported Shadowsocks cipher/i],
      ['ss://!!!bad!!!', /not valid base64/i],
    ];
    for (const [input, pattern] of badCases) {
      const res = parseXrayLink(input);
      expect('error' in res, `expected error for ${input}`).toBe(true);
      if ('error' in res) expect(res.error).toMatch(pattern);
    }
  });
});

describe('Subscriptions and JSON config import', () => {
  it('parses multi-line and base64-encoded subscriptions, reporting per-line errors', () => {
    const raw = [
      '# My subscription',
      `vless://${UUID}@a.example.com:443?security=tls#A`,
      'hysteria2://unsupported@example.com:443',
      `trojan://pw@b.example.com:443#B`,
      '',
    ].join('\n');
    const direct = parseSubscriptionText(raw);
    expect(direct.profiles.map((p) => p.name)).toEqual(['A', 'B']);
    expect(direct.errors).toHaveLength(1);
    expect(direct.errors[0]).toContain('Line 3');

    const encoded = parseSubscriptionText(b64(raw));
    expect(encoded.profiles.map((p) => p.name)).toEqual(['A', 'B']);
    expect(encoded.errors).toHaveLength(1);

    expect(parseSubscriptionText('').errors[0]).toMatch(/empty/i);
    expect(parseSubscriptionText(b64('just some random text')).errors[0]).toMatch(/did not contain any supported proxy links/i);
  });

  it('parses Xray JSON configs (full config, array, single outbound) and rejects invalid JSON', () => {
    const fullConfig = JSON.stringify({
      inbounds: [{ listen: '0.0.0.0', port: 1080, protocol: 'socks' }],
      outbounds: [
        {
          tag: 'proxy',
          protocol: 'vless',
          settings: {
            vnext: [{ address: 'x.example.com', port: 443, users: [{ id: UUID, encryption: 'none', flow: 'xtls-rprx-vision' }] }],
          },
          streamSettings: {
            network: 'grpc',
            security: 'reality',
            grpcSettings: { serviceName: 'api', multiMode: false },
            realitySettings: { serverName: 'www.apple.com', publicKey: PBK, shortId: '1234', fingerprint: 'chrome' },
          },
        },
        { protocol: 'freedom', tag: 'direct' },
        { protocol: 'blackhole', tag: 'block' },
      ],
    });
    const parsed = parseXrayJson(fullConfig);
    expect(parsed.errors).toEqual([]);
    expect(parsed.profiles).toHaveLength(1);
    expect(parsed.profiles[0]).toMatchObject({
      protocol: 'vless',
      host: 'x.example.com',
      port: 443,
      transport: 'grpc',
      serviceName: 'api',
      security: 'reality',
      realityPbk: PBK,
    });

    // Hardened runtime config ALWAYS binds 127.0.0.1 only (never inherits 0.0.0.0 from imported JSON)
    // and uses Xray v26.12.31 flat outbound settings (no vnext, no allowInsecure).
    const wsReality = parseXrayLink(`vless://${UUID}@edge.example.com:443?security=reality&sni=www.cloudflare.com&fp=chrome&pbk=${PBK}&sid=a1b2&type=ws&host=cdn.example.com&path=%2Fws&allowInsecure=1`);
    expect('profile' in wsReality).toBe(true);
    if (!('profile' in wsReality)) return;
    const runtime = buildXrayRuntimeConfig(wsReality.profile, 45123);
    expect(runtime.inbounds).toEqual([
      expect.objectContaining({ listen: '127.0.0.1', port: 45123, protocol: 'http' }),
    ]);
    expect(JSON.stringify(runtime)).not.toContain('0.0.0.0');
    expect(JSON.stringify(runtime)).not.toContain('vnext');
    expect(JSON.stringify(runtime)).not.toContain('allowInsecure');
    expect(runtime.outbounds).toEqual([
      expect.objectContaining({
        protocol: 'vless',
        settings: expect.objectContaining({ address: 'edge.example.com', port: 443, id: UUID, encryption: 'none' }),
        streamSettings: expect.objectContaining({
          network: 'ws',
          security: 'reality',
          wsSettings: expect.objectContaining({ host: 'cdn.example.com', path: '/ws' }),
          realitySettings: expect.objectContaining({ publicKey: PBK, shortId: 'a1b2' }),
        }),
      }),
    ]);

    // Flat Xray v26 JSON outbound is also accepted on import
    const flatV26 = parseXrayJson(
      JSON.stringify({
        outbounds: [
          {
            tag: 'v26-node',
            protocol: 'vless',
            settings: { address: 'v26.example.com', port: 443, id: UUID, encryption: 'none' },
            streamSettings: { network: 'ws', security: 'tls', wsSettings: { host: 'cdn.v26.example.com', path: '/ws' }, tlsSettings: { serverName: 'v26.example.com' } },
          },
        ],
      }),
    );
    expect(flatV26.errors).toEqual([]);
    expect(flatV26.profiles[0]).toMatchObject({ name: 'v26-node', host: 'v26.example.com', port: 443, transport: 'ws', security: 'tls', hostHeader: 'cdn.v26.example.com' });

    expect(parseXrayJson('{not json').errors[0]).toMatch(/Invalid JSON/i);
    expect(parseXrayJson(JSON.stringify({ outbounds: [{ protocol: 'freedom' }] })).errors[0]).toMatch(/helper outbounds/i);
    expect(parseXrayJson(JSON.stringify({ protocol: 'wireguard', settings: {} })).errors[0]).toMatch(/unsupported protocol/i);
  });
});

describe('Log sanitizer', () => {
  it('redacts proxy URIs, UUIDs, and secret key-value pairs', () => {
    const line = `failed to dial vless://${UUID}@secret.host:443?pbk=${PBK}&sid=deadbeef password="top$ecret" publicKey=${PBK} uuid=${UUID}`;
    const clean = sanitizeXrayLog(line);
    expect(clean).not.toContain(UUID);
    expect(clean).not.toContain(PBK);
    expect(clean).not.toContain('top$ecret');
    expect(clean).not.toContain('secret.host');
    expect(clean).toContain('<redacted-uri>');
    expect(clean).toContain('password=<redacted>');
  });

  it('decodes valid base64 and rejects bad padding', () => {
    expect(decodeBase64Text(b64UrlNoPad('hello:world'))).toBe('hello:world');
    expect(decodeBase64Text('a')).toBeNull();
  });
});

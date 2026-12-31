// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { buildInitialDoctorRows, classifyProbe, formatLatency, outcomeLabel, summarizeDoctorResult } from '../doctor';
import type { ProviderDef, RemoteConfig } from '../../remote/types';

const groqDef: ProviderDef = { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', discover: {}, signup: 'https://console.groq.com/keys' };
const kiloDef: ProviderDef = { id: 'kilo', name: 'Kilo Gateway', baseUrl: 'https://ai-gateway.kilo.ai/api/v1', keyless: true, discover: { freeOnly: true } };
const cfDef: ProviderDef = { id: 'cloudflare', name: 'Cloudflare Workers AI', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{account_id}/ai/v1', needs: ['account_id'], models: ['@cf/openai/gpt-oss-120b'] };

describe('Connection Doctor classification and modes', () => {
  it('classifies HTTP statuses and transport errors accurately', () => {
    expect(classifyProbe({ status: 200, latencyMs: 180 })).toMatchObject({ outcome: 'ok', httpStatus: 200, latencyMs: 180 });
    expect(classifyProbe({ status: 429, latencyMs: 210 })).toMatchObject({ outcome: 'ok', httpStatus: 429 });
    expect(classifyProbe({ status: 404 }, { hasFixedModelsOnly: true })).toMatchObject({ outcome: 'ok', httpStatus: 404 });
    expect(classifyProbe({ status: 401 })).toMatchObject({ outcome: 'bad-key', httpStatus: 401 });
    expect(classifyProbe({ status: 402 })).toMatchObject({ outcome: 'bad-key', httpStatus: 402 });
    expect(classifyProbe({ status: 403 })).toMatchObject({ outcome: 'forbidden', httpStatus: 403 });
    expect(classifyProbe({ errorCode: 'dns' })).toMatchObject({ outcome: 'dns' });
    expect(classifyProbe({ errorCode: 'timeout' })).toMatchObject({ outcome: 'timeout' });
    expect(classifyProbe({ errorCode: 'network' })).toMatchObject({ outcome: 'network' });
    expect(classifyProbe({ errorCode: 'missing-config' })).toMatchObject({ outcome: 'missing-config' });
    expect(classifyProbe({ detail: 'DNS lookup failed' })).toMatchObject({ outcome: 'dns' });
    expect(classifyProbe({ detail: 'operation timed out' })).toMatchObject({ outcome: 'timeout' });
  });

  it('handles Needs API key and Invalid API key (401 / otherAddress / unreadable)', () => {
    const needs = summarizeDoctorResult({
      def: groqDef,
      secretState: 'none',
      direct: { outcome: 'needs-key' },
      proxy: { outcome: 'skipped' },
      hasProxyConfigured: true,
    });
    expect(needs.outcome).toBe('needs-key');
    expect(needs.recommendedRoute).toBe('none');
    expect(needs.fixHint).toContain('https://console.groq.com/keys');

    const wrongOrigin = summarizeDoctorResult({
      def: groqDef,
      secretState: 'otherAddress',
      direct: { outcome: 'bad-key' },
      proxy: { outcome: 'skipped' },
      hasProxyConfigured: false,
    });
    expect(wrongOrigin.outcome).toBe('bad-key');
    expect(wrongOrigin.fixHint).toMatch(/another address/i);

    const badKey = summarizeDoctorResult({
      def: groqDef,
      secretState: 'set',
      direct: { outcome: 'bad-key', httpStatus: 401 },
      proxy: { outcome: 'bad-key', httpStatus: 401 },
      hasProxyConfigured: true,
    });
    expect(badKey.outcome).toBe('bad-key');
    expect(badKey.fixHint).toMatch(/HTTP 401/i);
  });

  it('recommends proxy when Direct is 403 / Timeout / DNS and Proxy succeeds', () => {
    for (const directOutcome of ['forbidden', 'timeout', 'dns'] as const) {
      const res = summarizeDoctorResult({
        def: kiloDef,
        secretState: 'none',
        direct: { outcome: directOutcome },
        proxy: { outcome: 'ok', httpStatus: 200, latencyMs: 240 },
        hasProxyConfigured: true,
      });
      expect(res.outcome).toBe('ok');
      expect(res.recommendedRoute).toBe('proxy');
      expect(res.fixHint.length).toBeGreaterThan(10);
    }
  });

  it('handles 403 Forbidden on both routes, Timeout, DNS error, and Missing config', () => {
    const both403 = summarizeDoctorResult({
      def: kiloDef,
      secretState: 'none',
      direct: { outcome: 'forbidden', httpStatus: 403 },
      proxy: { outcome: 'forbidden', httpStatus: 403 },
      hasProxyConfigured: true,
    });
    expect(both403.outcome).toBe('forbidden');
    expect(both403.recommendedRoute).toBe('none');
    expect(both403.fixHint).toMatch(/exit region/i);

    const directOnly403 = summarizeDoctorResult({
      def: kiloDef,
      secretState: 'none',
      direct: { outcome: 'forbidden', httpStatus: 403 },
      proxy: { outcome: 'not-configured' },
      hasProxyConfigured: false,
    });
    expect(directOnly403.outcome).toBe('forbidden');
    expect(directOnly403.fixHint).toMatch(/Built-in Xray|SOCKS5/i);

    const dnsErr = summarizeDoctorResult({
      def: kiloDef,
      secretState: 'none',
      direct: { outcome: 'dns' },
      proxy: { outcome: 'not-configured' },
      hasProxyConfigured: false,
    });
    expect(dnsErr.outcome).toBe('dns');
    expect(dnsErr.fixHint).toMatch(/remote DNS/i);

    const timeoutErr = summarizeDoctorResult({
      def: kiloDef,
      secretState: 'none',
      direct: { outcome: 'timeout' },
      proxy: { outcome: 'timeout' },
      hasProxyConfigured: true,
    });
    expect(timeoutErr.outcome).toBe('timeout');

    const cfMissing = summarizeDoctorResult({
      def: cfDef,
      secretState: 'set',
      direct: { outcome: 'missing-config' },
      proxy: { outcome: 'skipped' },
      hasProxyConfigured: true,
      missingParam: 'account_id',
    });
    expect(cfMissing.outcome).toBe('missing-config');
    expect(cfMissing.fixHint).toContain('account_id');
  });

  it('builds initial doctor rows and formats labels and latencies', () => {
    const cfg: RemoteConfig = {
      catalog: { ranking: [], exclude: [], providers: [{ ...groqDef, enabled: false }, { ...kiloDef, enabled: true }, { ...cfDef, enabled: true }] },
      user: {},
      secrets: { groq: 'none', cloudflare: 'set' },
    };
    const rows = buildInitialDoctorRows(cfg);
    expect(rows.map((r) => [r.providerId, r.outcome])).toEqual([
      ['groq', 'needs-key'],
      ['kilo', 'skipped'],
      ['cloudflare', 'missing-config'],
    ]);
    expect(outcomeLabel('ok', 200)).toBe('OK');
    expect(outcomeLabel('ok', 429)).toBe('OK (429)');
    expect(outcomeLabel('needs-key')).toBe('Needs API key');
    expect(outcomeLabel('bad-key', 401)).toBe('Invalid key (401)');
    expect(outcomeLabel('forbidden')).toBe('403 Forbidden');
    expect(outcomeLabel('timeout')).toBe('Timeout');
    expect(outcomeLabel('dns')).toBe('DNS error');
    expect(formatLatency(245)).toBe('245 ms');
    expect(formatLatency(1450)).toBe('1.45 s');
    expect(formatLatency(undefined)).toBe('—');
  });
});

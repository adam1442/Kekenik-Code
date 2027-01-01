import { describe, expect, it } from 'vitest';
import { GhostDiagnostics } from '../ghost/diag';
import { createGate } from '../ghost/gate';
import { GhostOrchestrator } from '../ghost/orchestrator';
import { allSources, ctxAt } from './ghostHarness';
import { SCENARIOS } from './typingCorpus';

const ask = (src: string, diag: GhostDiagnostics | null): Promise<unknown> =>
  new GhostOrchestrator({ sources: allSources, delayMs: () => 0, gate: createGate({ candidates: null }), diag: () => diag }).suggest(ctxAt(src), new AbortController().signal);

describe('ghost text diagnostics', () => {
  it('every source that offers nothing says why', async () => {
    const d = new GhostDiagnostics();
    await ask('class SecretType\n{\n    void HiddenMethod()\n    {\n        var secretValue = |\n    }\n}', d);
    const sources = new Set(d.report().last.map((x) => x.split(':')[0]));
    for (const s of allSources()) expect(sources.has(s.id), s.id).toBe(true);
  });
  it('never stores anything from the code', async () => {
    const d = new GhostDiagnostics();
    for (const s of SCENARIOS) await ask(s.src.replace(/\bS\b/g, 'Zzsecret'), d);
    const all = JSON.stringify(d.report());
    for (const word of ['Zzsecret', 'repo', 'FirstName', 'IRepo', '_name']) expect(all).not.toContain(`:${word}`);
    for (const [key] of d.report().totals) expect(key).toMatch(/^[a-z]+:[a-zA-Z.:-]+$/);
    d.note('ngram', 'var password = "x"'); // not a code: dropped
    d.note('ngram', 'My_Identifier');
    expect(JSON.stringify(d.report())).not.toMatch(/password|My_Identifier/);
    d.clear();
    expect(d.report()).toEqual({ last: [], totals: [] });
  });
  it('is off by default: sources get no recorder', async () => {
    let seen: unknown = 'unset';
    const o = new GhostOrchestrator({ delayMs: () => 0, sources: () => [{ id: 'x', isEnabled: () => true, async *provide(ctx) { seen = ctx.why; } }] });
    await o.suggest(ctxAt('class A { void M() { | } }'), new AbortController().signal);
    expect(seen).toBeUndefined();
  });
});

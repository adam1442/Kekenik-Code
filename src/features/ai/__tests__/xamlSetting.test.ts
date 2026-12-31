import { describe, expect, it } from 'vitest';
import { LOCAL_DEFAULTS, LOCAL_DEFS, resolveLocal, XAML_INLINE_SUPPORTED } from '../providers/local/settings';

// ── SC-20: only what the editor can really do is offered ─────────────────────────────────────────────────────────────
describe('SC-20 XAML model suggestions', () => {
  it('the editor registers the inline provider for C# only, so the XAML switch is not offered and is off', () => {
    expect(XAML_INLINE_SUPPORTED).toBe(false);
    const def = LOCAL_DEFS.find((d) => d.key === 'ai.local.langXaml')!;
    expect(def.default).toBe(false);
    // hidden in every settings state — it cannot be switched on from the UI
    for (const on of [true, false]) expect(def.visibleWhen?.((k: string) => on || k === 'x')).toBe(false);
    expect(LOCAL_DEFAULTS.langXaml).toBe(false);
  });

  it('a value left over from an older version (true) has no effect; C# is unaffected', () => {
    const r = resolveLocal({ 'ai.local.langXaml': true, 'ai.local.langCs': true });
    expect(r.langXaml).toBe(false);
    expect(r.langCs).toBe(true);
    expect(resolveLocal({ 'ai.local.langCs': false }).langCs).toBe(false);
  });

  it('every other local-model switch is still visible when the feature is on (no regression of the page)', () => {
    const g = (k: string): unknown => k === 'smart.enabled' || k === 'smart.ghostText' || k === 'ai.local.enabled';
    const visible = LOCAL_DEFS.filter((d) => d.visibleWhen?.(g)).map((d) => d.key);
    expect(visible).toContain('ai.local.langCs');
    expect(visible).not.toContain('ai.local.langXaml');
  });
});

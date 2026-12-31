import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const loaded = new Set<string>();
vi.mock('../ChatPanel', () => { loaded.add('panel'); return { default: () => null }; });
vi.mock('../services', () => { loaded.add('services'); return {}; });
vi.mock('../../remote', () => { loaded.add('remote'); return {}; });
vi.mock('@/app/services', () => ({ platformReady: new Promise(() => undefined), platform: () => ({}) }));

describe('the chat costs nothing until it is opened', () => {
  it('registering adds the tool window and actions without loading the panel, store or router', async () => {
    const timers = vi.spyOn(globalThis, 'setTimeout');
    await import('../register');
    const { toolWindows } = await import('@/shell/toolWindows');
    const d = toolWindows.get('ai-chat')!;
    expect(d).toMatchObject({ anchor: 'right', defaultVisible: true });
    expect([...loaded]).toEqual([]);
    expect(timers).not.toHaveBeenCalled();
    await d.component();
    expect([...loaded]).toContain('panel');
  });

  it('register.ts imports nothing of the chat statically', () => {
    const src = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
    const statics = [...src.matchAll(/^import .*from '([^']+)';/gm)].map((m) => m[1]!);
    expect(statics.filter((s) => s.startsWith('.'))).toEqual([]);
  });
});

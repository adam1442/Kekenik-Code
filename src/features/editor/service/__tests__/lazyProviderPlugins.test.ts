import { afterEach, describe, expect, it, vi } from 'vitest';
import { DisposableStore } from '@/core/disposable';
import { runInScope } from '@/core/registrationScope';
import type { Disposable } from '@/platform/types';

/** D-02: MVVM and Postfix both register their Monaco provider through `startOnFirstLanguage('csharp', …)`; enable/disable is scoped. */
const calls = vi.hoisted(() => [] as Array<{ lang: string; load: () => Promise<Disposable>; tag: string }>);
vi.mock('../startOnFirstLanguage', () => ({ startOnFirstLanguage: (lang: string, load: () => Promise<Disposable>, tag: string) => { calls.push({ lang, load, tag }); } }));
const mvvmProvider = vi.hoisted(() => vi.fn(() => ({ dispose: () => undefined })));
const postfixProvider = vi.hoisted(() => vi.fn(() => ({ dispose: () => undefined })));
vi.mock('@/features/editor/monaco/loader', () => ({ loadMonaco: async () => ({ fake: 'monaco' }) }));
vi.mock('@/features/mvvm/provider', () => ({ registerMvvmProvider: mvvmProvider }));
vi.mock('@/features/postfix/provider', () => ({ registerPostfixProvider: postfixProvider }));

afterEach(() => { calls.length = 0; });

describe.each([
  ['mvvm', () => import('@/features/mvvm/register'), mvvmProvider],
  ['postfix', () => import('@/features/postfix/register'), postfixProvider],
])('%s register()', (tag, load, provider) => {
  it('enables the lazy C# provider once and can be disabled and enabled again', async () => {
    const { register } = await load();
    for (let round = 0; round < 2; round++) {
      const scope = new DisposableStore();
      runInScope(scope, () => register());
      expect(calls).toHaveLength(round + 1);
      const c = calls[round];
      expect([c.lang, c.tag]).toEqual(['csharp', tag]);
      expect(provider).toHaveBeenCalledTimes(round);
      await c.load();
      expect(provider).toHaveBeenCalledTimes(round + 1);
      expect(provider).toHaveBeenLastCalledWith({ fake: 'monaco' });
      scope.dispose();
    }
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, unknown>();
const confirmBox = vi.fn(async (_title: string, _message: string, _ok?: string) => false);

vi.mock('@/app/services', () => ({
  platform: () => ({ store: { get: async (k: string) => store.get(k), set: async (k: string, v: unknown) => void store.set(k, v), delete: async (k: string) => void store.delete(k) } }),
}));
vi.mock('@/features/resx/resxDialogs', () => ({ confirmBox }));

const { askAssemblyTrustAgain, confirmAssemblyTrust, isAssemblyTrusted } = await import('./trust');
const { confirmAction } = await import('./placeholderAction');

beforeEach(() => {
  store.clear();
  confirmBox.mockReset().mockResolvedValue(false);
  askAssemblyTrustAgain();
});

describe('assembly confirmation (XP-08)', () => {
  it('does not ask again after "No", for each project separately', async () => {
    expect(await confirmAssemblyTrust('/app')).toBe(false);
    expect(await confirmAssemblyTrust('/app')).toBe(false); // the next save
    expect(confirmBox).toHaveBeenCalledTimes(1);
    expect(await confirmAssemblyTrust('/referencing')).toBe(false);
    expect(await confirmAssemblyTrust('/referencing')).toBe(false);
    expect(confirmBox).toHaveBeenCalledTimes(2);
  });

  it('asks again after "Confirm…", also for referencing projects', async () => {
    await confirmAssemblyTrust('/app');
    await confirmAssemblyTrust('/referencing');
    askAssemblyTrustAgain();
    confirmBox.mockResolvedValue(true);
    expect(await confirmAssemblyTrust('/app')).toBe(true);
    expect(await confirmAssemblyTrust('/referencing')).toBe(true);
    expect(await isAssemblyTrusted('/app')).toBe(true);
    expect(confirmBox).toHaveBeenCalledTimes(4);
  });

  it('shows one dialog for two renders at once', async () => {
    expect(await Promise.all([confirmAssemblyTrust('/app'), confirmAssemblyTrust('/app')])).toEqual([false, false]);
    expect(confirmBox).toHaveBeenCalledTimes(1);
  });

  it('offers the button whenever something is unconfirmed', () => {
    expect(confirmAction([])).toBeNull();
    expect(confirmAction(['Lib.Tests'])).toMatchObject({ kind: 'trust', text: expect.stringContaining('Lib.Tests') });
  });
});

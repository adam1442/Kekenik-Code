import { describe, expect, it, vi } from 'vitest';
import { PreviewHostClient } from './hostClient';
import { usePreviewHost } from './hostStore';

vi.mock('@/features/trust/trustCore', () => ({ isTrusted: () => false }));

describe('Restricted Mode (XP-11)', () => {
  it('starts no process and does not claim that assemblies would be loaded', async () => {
    const factory = vi.fn();
    await expect(new PreviewHostClient(factory).ensureStarted()).rejects.toThrow('trusted workspace');
    expect(factory).not.toHaveBeenCalled();
    expect(usePreviewHost.getState().message).toContain('Restricted Mode');
    expect(usePreviewHost.getState().message).not.toMatch(/assembl/i);
  });
});

import { describe, expect, it } from 'vitest';
import { stacksSampled } from '@/features/profiler/model/sampling';

describe('stacksSampled', () => {
  it('follows the providers of the session', () => {
    expect(stacksSampled({ profile: 'cpu', providers: ['Microsoft-DotNETCore-SampleProfiler:0xF00000000000:4'] })).toBe(true);
    expect(stacksSampled({ profile: 'memory', providers: ['Microsoft-Windows-DotNETRuntime:0x80000:4'] })).toBe(false);
  });
  it('falls back to the profile when there is no provider list', () => {
    expect(stacksSampled({ profile: 'memory', providers: [] })).toBe(false);
    expect(stacksSampled({ profile: 'quick', providers: [] })).toBe(true);
  });
});

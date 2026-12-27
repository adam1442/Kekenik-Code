import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LaunchProfile } from '@/features/project/types';
import { NO_LAUNCH, projectProfiles, resolveLaunch, splitCommandLine } from '@/features/profiler/model/launchOptions';
import { loadPrefs, savedLaunch, useProfilerUi } from '@/features/profiler/store/uiStore';

const web: LaunchProfile = {
  name: 'web', commandName: 'Project', applicationUrl: 'https://localhost:5001;http://localhost:5000',
  commandLineArgs: '--name="a b" --verbose', environmentVariables: { ASPNETCORE_ENVIRONMENT: 'Development', Mode: 'profile' },
};

describe('launch options', () => {
  it('passes nothing when nothing is set', () => {
    expect(resolveLaunch(NO_LAUNCH, undefined)).toEqual({ args: null, env: null });
  });

  it('applies a profile: arguments, variables and the application URL', () => {
    expect(resolveLaunch({ ...NO_LAUNCH, profile: 'web' }, web)).toEqual({
      args: ['--name=a b', '--verbose'],
      env: { ASPNETCORE_URLS: web.applicationUrl, ASPNETCORE_ENVIRONMENT: 'Development', Mode: 'profile' },
    });
  });

  it('lets typed values win, whatever the case of the name, and protects the diagnostics connection', () => {
    const r = resolveLaunch({ profile: 'web', args: '--x "1 2"', env: 'MODE=mine\n# c\nDOTNET_DiagnosticPorts=x\nDOTNET_EnableEventPipe=1' }, web);
    expect(r.args).toEqual(['--x', '1 2']);
    expect(r.env).toEqual({ ASPNETCORE_URLS: web.applicationUrl, ASPNETCORE_ENVIRONMENT: 'Development', MODE: 'mine' });
  });

  it('lets the profile’s own ASPNETCORE_URLS win over applicationUrl, as dotnet run does', () => {
    expect(resolveLaunch(NO_LAUNCH, { ...web, commandLineArgs: undefined, environmentVariables: { ASPNETCORE_URLS: 'http://x' } }).env).toEqual({ ASPNETCORE_URLS: 'http://x' });
  });

  it('splits a command line like .NET does', () => {
    expect(splitCommandLine('a "b c" d="e f" "" g\\"h C:\\dir\\ "C:\\x y\\\\"')).toEqual(['a', 'b c', 'd=e f', '', 'g"h', 'C:\\dir\\', 'C:\\x y\\']);
    expect(splitCommandLine('   ')).toEqual([]);
  });

  it('offers only Project profiles', () => {
    const list = [web, { name: 'iis', commandName: 'IISExpress' }, { name: 'exe', commandName: 'Executable' }, { name: 'bare' }];
    expect(projectProfiles(list).map((p) => p.name)).toEqual(['web', 'bare']);
  });
});

describe('launch options are kept per workspace', () => {
  const data = new Map<string, string>();
  beforeEach(() => {
    data.clear();
    vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) });
    loadPrefs('C:/one');
  });

  it('saves and restores them, and leaves nothing behind when cleared', () => {
    useProfilerUi.getState().setLaunch('C:\\one\\App\\App.csproj', { args: '-v' });
    loadPrefs('C:/two');
    expect(useProfilerUi.getState().launch).toEqual({});
    // Also readable before the panel has loaded that workspace again.
    expect(savedLaunch('C:/one', 'c:/one/app/app.csproj')).toEqual({ args: '-v', env: '', profile: '' });
    loadPrefs('C:/one');
    useProfilerUi.getState().setLaunch('C:/one/App/App.csproj', { args: '' });
    expect([...data.values()].join()).not.toContain('launch');
  });

  it('ignores a damaged entry', () => {
    data.set('kekenik.profiler.ui:c:/bad', JSON.stringify({ launch: { a: null, b: { args: '' }, c: { env: 'A=1' } } }));
    loadPrefs('C:/bad');
    expect(useProfilerUi.getState().launch).toEqual({ c: { args: '', env: 'A=1', profile: '' } });
  });
});

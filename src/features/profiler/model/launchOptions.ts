import { splitArgs } from '@/features/dotnet/commands';
import { parseEnvLines } from '@/features/dotnet/toolSettings';
import type { LaunchProfile } from '@/features/project/types';

/** The "Advanced launch options" of one project, as typed. Profile values are never copied here: only its name. */
export interface LaunchOptions {
  /** Command line text. Replaces the profile's `commandLineArgs` when not empty (as `dotnet run -- …` does). */
  args: string;
  /** `NAME=value` per line. Wins over the profile. */
  env: string;
  /** launchSettings.json profile name; '' = none. */
  profile: string;
}

export const NO_LAUNCH: LaunchOptions = { args: '', env: '', profile: '' };

export const hasLaunch = (o: LaunchOptions | undefined): boolean => !!o && !!(o.args.trim() || o.env.trim() || o.profile);

/** Only `Project` profiles can be applied (a missing commandName counts as one, as in the run configurations). */
export const projectProfiles = (list: readonly LaunchProfile[]): LaunchProfile[] =>
  list.filter((p) => !!p && (p.commandName ?? 'Project') === 'Project');

/** These would take the diagnostics connection away from the recording. */
const RESERVED = new Set(['dotnet_diagnosticports', 'dotnet_enableeventpipe']);

/** Command line rules of .NET on Windows (what `dotnet run` does with `commandLineArgs`): `--x="a b"` is one argument. */
export function splitCommandLine(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let any = false;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    let c = text[i]!;
    if (c === '\\') {
      let n = 1;
      while (text[i + n] === '\\') n++;
      if (text[i + n] === '"') {
        cur += '\\'.repeat(n >> 1);
        if (n % 2) { cur += '"'; i += n; } else i += n - 1;
      } else { cur += '\\'.repeat(n); i += n - 1; }
      any = true;
      continue;
    }
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cur += '"'; i++; } else quoted = !quoted;
      any = true;
      continue;
    }
    if (!quoted && /\s/.test(c)) {
      if (any) out.push(cur);
      cur = '';
      any = false;
      continue;
    }
    cur += c;
    any = true;
  }
  if (any) out.push(cur);
  return out;
}

/** `null` = nothing to pass, so a recording without options is exactly what it was before. */
export function resolveLaunch(o: LaunchOptions, profile: LaunchProfile | undefined): { args: string[] | null; env: Record<string, string> | null } {
  // Windows variable names ignore case: a later value replaces an earlier one however it is spelt.
  const vars = new Map<string, [string, string]>();
  const set = (name: string, value: unknown): void => {
    const key = name.toLowerCase();
    if (name && typeof value === 'string' && !RESERVED.has(key)) vars.set(key, [name, value]);
  };
  if (typeof profile?.applicationUrl === 'string' && profile.applicationUrl.trim()) set('ASPNETCORE_URLS', profile.applicationUrl.trim());
  for (const [k, v] of Object.entries(profile?.environmentVariables ?? {})) set(k, v);
  for (const [k, v] of Object.entries(parseEnvLines(o.env))) set(k, v);

  const fromProfile = typeof profile?.commandLineArgs === 'string' ? profile.commandLineArgs : '';
  const args = o.args.trim() ? splitArgs(o.args) : splitCommandLine(fromProfile);
  return { args: args.length ? args : null, env: vars.size ? Object.fromEntries(vars.values()) : null };
}

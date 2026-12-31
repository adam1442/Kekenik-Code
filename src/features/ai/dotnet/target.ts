/** What the project being discussed can compile: TargetFramework(s) and LangVersion, reduced to the weakest combination. Pure. */
import { parseTfm } from '@/features/project/tfm';

export interface ProjectFacts {
  name: string;
  targetFrameworks: string[];
  /** Raw `<LangVersion>`, when set. */
  langVersion?: string;
  wpf?: boolean;
  packages?: string[];
}

export interface Target {
  /** `false` = no project is known; nothing may be assumed. */
  known: boolean;
  /** Lowest modern .NET major among the targets; `0` when one of them is .NET Framework / Standard / unknown. */
  net: number;
  /** C# version every target can use. */
  csharp: number;
  preview: boolean;
  framework: boolean;
  wpf: boolean;
  packages: string[];
  projects: ProjectFacts[];
}

/** Default C# version of a target framework (docs: "C# language versioning"). */
export function defaultCsharp(tfm: string): number {
  const t = parseTfm(tfm);
  if (t.family === 'net') return t.major + 4; // net5 → 9 … net11 → 15
  if (t.family === 'netcoreapp') return t.major >= 3 ? 8 : 7.3;
  if (t.family === 'netstandard') return t.major === 2 && t.minor >= 1 ? 8 : 7.3;
  return 7.3;
}

export function csharpOf(tfm: string, langVersion?: string): { version: number; preview: boolean } {
  const def = defaultCsharp(tfm);
  const v = langVersion?.trim().toLowerCase();
  if (v === 'preview') return { version: def, preview: true };
  const n = v ? Number(v) : NaN;
  // `latest` depends on the installed SDK, which is not known here: stay with what the framework guarantees.
  return { version: Number.isFinite(n) && n > 0 ? n : def, preview: false };
}

export function targetOf(projects: ProjectFacts[]): Target {
  let net = Infinity;
  let csharp = Infinity;
  let preview = projects.length > 0;
  let framework = false;
  for (const p of projects) {
    for (const tfm of p.targetFrameworks) {
      const t = parseTfm(tfm);
      net = Math.min(net, t.family === 'net' ? t.major : 0);
      framework ||= t.family === 'netframework';
      const cs = csharpOf(tfm, p.langVersion);
      csharp = Math.min(csharp, cs.version);
      preview &&= cs.preview;
    }
  }
  const known = Number.isFinite(net);
  return {
    known, net: known ? net : 0, csharp: known ? csharp : 0, preview: known && preview, framework,
    wpf: projects.some((p) => p.wpf), packages: [...new Set(projects.flatMap((p) => p.packages ?? []))], projects,
  };
}

/** Features by the C# version that introduced them, to tell the model what it must not use. */
const SINCE: [number, string][] = [
  [8, 'nullable reference types, switch expressions, `await foreach`, ranges'],
  [9, 'records, init accessors, target-typed `new`'],
  [10, 'file-scoped namespaces, global usings, record structs'],
  [11, 'required members, raw string literals, list patterns, generic math'],
  [12, 'primary constructors on classes, collection expressions `[..]`'],
  [13, '`params` collections, the `Lock` type'],
  [14, 'the `field` keyword, extension blocks, null-conditional assignment'],
  [15, 'union types, `closed` classes, `with(...)` in collection expressions, extension indexers, labeled break/continue'],
];

export function describeTarget(t: Target): string {
  if (!t.known) return 'Target framework: unknown (no project loaded). Ask before using anything newer than C# 7.3, or say which version your code needs.';
  const list = t.projects.slice(0, 8).map((p) => `${p.name} (${p.targetFrameworks.join(';') || '?'}${p.langVersion ? `, LangVersion ${p.langVersion}` : ''}${p.wpf ? ', WPF' : ''})`);
  const banned = SINCE.filter(([v]) => v > t.csharp).map(([v, what]) => `C# ${v}: ${what}`);
  const lines = [`Projects in scope: ${list.join('; ')}.`, `Write code that compiles with C# ${t.csharp}${t.preview ? ' (preview)' : ''}${t.framework ? ' on .NET Framework' : ''}.`];
  if (banned.length) lines.push(`Never use or suggest these, they do not compile here: ${banned.join(' | ')}.`);
  if (t.net < 11) lines.push('.NET 11 APIs, runtime-async and EF Core 11 are not available.');
  return lines.join('\n');
}

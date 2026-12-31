/** What the chat knows about the whole solution: its map, which View goes with which ViewModel, and files a question is about. Pure. */

export interface MapProject {
  name: string;
  /** Project folder relative to the workspace, `/` separated, '' for the root. */
  dir: string;
  targetFrameworks: string[];
  langVersion?: string;
  kind: string;
  wpf?: boolean;
  references: string[];
  packages: string[];
}

const norm = (p: string): string => p.replace(/\\/g, '/');
const base = (p: string): string => norm(p).slice(norm(p).lastIndexOf('/') + 1);
const BUILD_OUTPUT = /(^|\/)(bin|obj|\.git|\.vs|node_modules|packages)\//i;

export function solutionMap(projects: MapProject[], files: readonly string[], maxChars = 12_000): string {
  const sources = files.map(norm).filter((f) => /\.(cs|xaml|resx)$/i.test(f) && !BUILD_OUTPUT.test(f) && !/\.(g|g\.i|designer)\.cs$/i.test(f)).sort();
  const owner = (f: string): number => {
    let best = -1;
    let length = -1;
    projects.forEach((p, i) => {
      if ((!p.dir || f.toLowerCase().startsWith(`${p.dir.toLowerCase()}/`)) && p.dir.length > length) { best = i; length = p.dir.length; }
    });
    return best;
  };
  const out: string[] = [];
  const groups = new Map<number, string[]>();
  for (const f of sources) {
    const i = owner(f);
    groups.set(i, [...(groups.get(i) ?? []), f]);
  }
  for (const [i, p] of projects.entries()) {
    out.push(`## ${p.name} [${p.kind}] ${p.targetFrameworks.join(';')}${p.langVersion ? ` LangVersion=${p.langVersion}` : ''}`);
    if (p.references.length) out.push(`references: ${p.references.join(', ')}`);
    if (p.packages.length) out.push(`packages: ${p.packages.join(', ')}`);
    for (const f of groups.get(i) ?? []) out.push(`- ${p.dir ? f.slice(p.dir.length + 1) : f}`);
  }
  for (const f of groups.get(-1) ?? []) out.push(`- ${f}`);
  const text = out.join('\n');
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  return `${cut.slice(0, cut.lastIndexOf('\n'))}\n… (${sources.length} source files in total)`;
}

/** `vm:MainViewModel` named by a XAML file as its data type or data context. */
export function viewModelsOf(xaml: string): string[] {
  const out = new Set<string>();
  for (const re of [
    /(?:DataType|d:DataContext)\s*=\s*"\{(?:x:Type\s+|d:DesignInstance\s+(?:Type=)?(?:\{x:Type\s+)?)?(?:\w+:)?(\w+)/g,
    /<(?:\w+\.)?DataContext>\s*<\w+:(\w+)/g,
  ]) for (let m = re.exec(xaml); m; m = re.exec(xaml)) out.add(m[1]!);
  return [...out];
}

/** Code-behind, ViewModel ↔ View by the usual names (and the types the XAML names). */
export function relatedByName(path: string, files: readonly string[], xamlText?: string): string[] {
  const file = base(path);
  const wanted: string[] = [];
  const xaml = /^(.+)\.xaml(\.cs)?$/i.exec(file);
  const vm = /^(.+?)ViewModel\.cs$/i.exec(file);
  if (xaml) {
    const name = xaml[1]!;
    wanted.push(xaml[2] ? `${name}.xaml` : `${name}.xaml.cs`);
    const stem = name.replace(/(View|Window|Page|Control|Dialog)$/, '');
    for (const t of xamlText ? viewModelsOf(xamlText) : []) wanted.push(`${t}.cs`);
    wanted.push(`${stem}ViewModel.cs`, `${name}ViewModel.cs`);
  } else if (vm) {
    const stem = vm[1]!;
    const names = /(View|Window|Page|Control|Dialog)$/.test(stem) ? [stem] : [`${stem}View`, stem, `${stem}Window`, `${stem}Page`, `${stem}Control`, `${stem}Dialog`];
    for (const n of names) wanted.push(`${n}.xaml`);
  }
  const self = norm(path).toLowerCase();
  const out: string[] = [];
  for (const w of wanted) {
    const hit = files.find((f) => base(f).toLowerCase() === w.toLowerCase() && !BUILD_OUTPUT.test(norm(f)) && !self.endsWith(norm(f).toLowerCase()));
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

/** Files whose name (or type name) appears in the question: `MainViewModel`, `OrderService.cs`. */
export function filesMentioned(question: string, files: readonly string[], max = 2): string[] {
  const words = new Set((question.match(/\b[A-Z][A-Za-z0-9_]{3,}(?:\.(?:xaml\.cs|cs|xaml))?\b/g) ?? []).map((w) => w.toLowerCase()));
  if (!words.size) return [];
  const out: string[] = [];
  for (const f of files) {
    if (BUILD_OUTPUT.test(norm(f))) continue;
    const name = base(f).toLowerCase();
    if (words.has(name) || (/\.(cs|xaml)$/.test(name) && words.has(name.replace(/\.(xaml\.cs|cs|xaml)$/, '')))) out.push(f);
    if (out.length >= max) break;
  }
  return out;
}

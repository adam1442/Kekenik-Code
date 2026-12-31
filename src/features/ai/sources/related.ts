import type { TypeInfo } from '@/features/xaml/project/csindex/types';
import type { ContextItem, ContextRequest, ContextSource } from '../types';
import { outlineOf } from './projectTypes';

const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();
const fileOf = (info: TypeInfo): string => (info.parts as { file?: string }[])[0]?.file ?? '';

interface ViewIndex {
  typeNamed(simple: string): TypeInfo[];
  xamlFiles?(): { cls?: string; vmType?: string }[];
}
const isViewIndex = (w: unknown): w is ViewIndex => typeof w === 'object' && w !== null && typeof (w as ViewIndex).typeNamed === 'function';

const VIEW_SUFFIX = /(View|Window|Page|UserControl|Control|Dialog)$/;

/** Candidate ViewModel names of a view class: from the XAML (`d:DataContext`, `<X.DataContext>`) first, then the naming convention. */
export function viewModelCandidates(view: string, xaml: { cls?: string; vmType?: string }[] = []): string[] {
  const out: string[] = [];
  for (const x of xaml) if (x.vmType && x.cls && (x.cls === view || x.cls.endsWith(`.${view}`))) out.push(x.vmType);
  const base = view.replace(VIEW_SUFFIX, '');
  if (base && base !== view) out.push(`${base}ViewModel`, `${base}VM`);
  return [...new Set(out)];
}

/** Declarations of the ViewModel that belongs to the view being edited (its code-behind): the properties and commands the code talks to. */
export class ViewModelSource implements ContextSource {
  readonly id = 'caret.viewmodel';
  async collect(req: ContextRequest, signal: AbortSignal): Promise<ContextItem[]> {
    const view = req.caret?.type?.name;
    if (!view || !isViewIndex(req.workspace) || signal.aborted) return [];
    const here = req.path ? norm(req.path) : '';
    for (const name of viewModelCandidates(view, req.workspace.xamlFiles?.())) {
      const infos = req.workspace.typeNamed(name);
      if (infos.length !== 1) continue;
      const f = fileOf(infos[0]);
      if (f && norm(f) === here) continue;
      return [{ id: `vm:${infos[0].fullName}`, kind: 'symbol', label: `${infos[0].name}.cs`, text: outlineOf(infos[0]), priority: 0.7, trim: 'end' }];
    }
    return [];
  }
}

export interface BodyEntry { type: string; name: string; returnType: string; params: { type: string; name: string }[]; mods: string[]; body: string }
interface BodyIndex { bodies(): BodyEntry[] }
const isBodyIndex = (w: unknown): w is BodyIndex => typeof w === 'object' && w !== null && typeof (w as BodyIndex).bodies === 'function';

const words = (s: string): string[] => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** How alike two methods are: name words (strongest), return type, parameter types. 0 = unrelated. */
export function methodSimilarity(cur: { name: string; returnType: string; params: { type: string }[] }, cand: BodyEntry): number {
  const a = new Set(words(cur.name));
  const b = words(cand.name);
  let s = 0;
  if (cur.name === cand.name) s += 3;
  s += 2 * (b.filter((w) => a.has(w)).length / Math.max(1, Math.max(a.size, b.length)));
  if (cur.returnType.replace(/\s+/g, '') === cand.returnType.replace(/\s+/g, '')) s += 0.7;
  const pt = new Set(cur.params.map((p) => p.type));
  if (pt.size && cand.params.length) s += 0.8 * (cand.params.filter((p) => pt.has(p.type)).length / Math.max(pt.size, cand.params.length));
  return s;
}

/** One method from elsewhere in the project that looks like the one being written (same name words / signature): shows the project's habits. */
export class SimilarMethodSource implements ContextSource {
  readonly id = 'caret.similar';
  async collect(req: ContextRequest, signal: AbortSignal): Promise<ContextItem[]> {
    const m = req.caret?.member;
    if (!m || !isBodyIndex(req.workspace) || signal.aborted) return [];
    const self = req.caret?.type?.name;
    let best: BodyEntry | null = null;
    let top = 1.6; // threshold: a shared name word plus a matching return or parameter type
    for (const b of req.workspace.bodies()) {
      if (b.type === self && b.name === m.name) continue; // that is the method being written
      const s = methodSimilarity(m, b);
      if (s > top) { top = s; best = b; }
    }
    if (!best) return [];
    const sig = `${best.mods.join(' ')} ${best.returnType} ${best.name}(${best.params.map((p) => `${p.type} ${p.name}`).join(', ')})`.trim();
    return [{ id: `similar:${best.type}.${best.name}`, kind: 'snippet', label: `${best.type}.cs`, text: `// a similar method in ${best.type}\n${sig}\n{\n${best.body.replace(/^\n+|\s+$/g, '')}\n}\n`, priority: 0.6, trim: 'end' }];
  }
}

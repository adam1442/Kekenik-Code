import { elementAt } from '@/features/xaml/parser/queries';
import { parseMarkup, type MarkupExtension } from '@/features/xaml/parser/markup';
import type { Range, XamlDocument, XamlElement } from '@/features/xaml/parser/types';
import type { WpfProject } from '@/features/xaml/project/core/project';
import { ResourceIndex, type ResEntry } from '@/features/xaml/project/resources/resourceIndex';
import { findXamlColors, formatWpfColor, isBrushProp, parseWpfColor } from '@/features/xaml/x3/colors/model';
import { namedColor } from '@/features/xaml/x3/colors/named';
import type { Hit, Lookup, Rgba } from './hit';

const REF = /^(StaticResource|DynamicResource|ThemeResource)$/;
const same = (a: Rgba, b: Rgba): boolean => a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;

const keyOf = (ext: MarkupExtension, src: string): string =>
  /^\{\s*[\w:]+\s+(?:ResourceKey\s*=\s*)?([^\s,{}=]+)\s*\}$/.exec(src.slice(ext.range.start - ext.base, ext.range.end - ext.base))?.[1] ?? '';

class Resolver {
  private readonly res: ResourceIndex;
  private readonly env;
  constructor(private readonly path: string, private readonly doc: XamlDocument | null, private readonly project?: WpfProject) {
    this.res = project?.res ?? new ResourceIndex();
    this.env = project?.env() ?? { roots: [] };
  }

  /** `at` < 0: no usage position (C#). Unknown scope falls back to project dictionaries only when they all agree. */
  color(key: string, at: number, mode: 'static' | 'dynamic', depth = 0): Rgba | null {
    if (depth > 8 || !key) return null;
    if (this.doc && at >= 0) {
      const seen = this.res.visibleAt(this.path, this.doc, at, mode, this.env);
      const hit = seen.map.get(key);
      if (hit) return this.ofEntry(hit.entry, mode, depth);
      if (mode === 'static' && seen.forward.has(key)) return null; // WPF would fail to load this
    }
    const found = this.res.findEntries(key).map((e) => this.ofEntry(e, mode, depth));
    const first = found[0];
    return first && found.every((c) => c && same(c, first)) ? first : null;
  }

  private ofEntry(e: ResEntry, mode: 'static' | 'dynamic', depth: number): Rgba | null {
    const live = e.file === this.path && this.doc;
    const doc = live ? this.doc! : this.project?.xamlDoc(e.file);
    const el = doc && elementAt(doc, e.elStart + 1);
    if (!doc || !el || (el.name.local !== 'Color' && el.name.local !== 'SolidColorBrush')) return null;
    const value = el.attributes.find((a) => a.name.local === 'Color')?.value ?? el.text.map((r) => doc.text.slice(r.start, r.end)).join('');
    const literal = parseWpfColor(value);
    if (literal) return literal.rgba;
    const ext = parseMarkup(value.trim());
    if (!ext || !REF.test(ext.name)) return null;
    // resolve the alias where the definition stands
    const key = keyOf(ext, value.trim());
    return live ? this.color(key, el.range.start, mode, depth + 1) : new Resolver(e.file, doc, this.project).color(key, el.range.start, mode, depth + 1);
  }
}

export function resourceLookup(project: WpfProject | undefined, path: string): Lookup {
  const r = new Resolver(path, null, project);
  return (key) => r.color(key, -1, 'dynamic');
}

export function findXamlColorHits(doc: XamlDocument, path: string, project?: WpfProject): Hit[] {
  const resolver = new Resolver(path, doc, project);
  const hits: Hit[] = [];
  const literal = (range: Range, value: string): void => {
    const p = parseWpfColor(value);
    if (p) hits.push({ start: range.start, end: range.end, rgba: p.rgba, write: (c) => formatWpfColor(c, p) });
  };
  const trimmed = (start: number, raw: string): Range => ({ start: start + raw.length - raw.trimStart().length, end: start + raw.trimEnd().length });

  for (const h of findXamlColors(doc)) literal(h.range, doc.text.slice(h.range.start, h.range.end));
  const done = new Set(hits.map((h) => h.start));

  const markup = (ext: MarkupExtension, src: string, at: number): void => {
    if (REF.test(ext.name)) {
      const key = keyOf(ext, src);
      const rgba = resolver.color(key, at, ext.name === 'StaticResource' ? 'static' : 'dynamic');
      if (rgba) hits.push({ start: ext.range.start, end: ext.range.end, rgba, note: `resource "${key}" (edit its definition)` });
      return;
    }
    if (ext.name === 'x:Static') {
      const text = src.slice(ext.range.start - ext.base, ext.range.end - ext.base);
      const n = namedColor(/(?:Colors|Brushes)\.(\w+)\s*\}$/.exec(text)?.[1] ?? '');
      if (n) hits.push({ start: ext.range.start, end: ext.range.end, rgba: n, note: 'x:Static member' });
      return;
    }
    // {Binding …, FallbackValue=#F00}
    for (const m of src.slice(ext.range.start - ext.base, ext.range.end - ext.base).matchAll(/\b(?:FallbackValue|TargetNullValue)\s*=\s*(#[0-9a-fA-F]+)/g)) {
      const start = ext.range.start + m.index + m[0].length - m[1].length;
      if (!done.has(start)) literal({ start, end: start + m[1].length }, m[1]);
      done.add(start);
    }
    ext.nested.forEach((n) => markup(n, src, at));
  };

  const colorElement = (el: XamlElement): boolean => /^(Color|SolidColorBrush)$/.test(el.name.local) || /Setter\.Value$|(Color|Brush|Background|Foreground|Fill|Stroke)$/.test(el.name.local);

  for (const el of doc.elements) {
    for (const a of el.attributes) {
      if (a.isNamespaceDecl) continue;
      const start = a.valueRange.start;
      if (a.value.trimStart().startsWith('{')) {
        const ext = parseMarkup(a.raw, start);
        const prop = a.name.local === 'Value' ? (el.attributes.find((x) => x.name.local === 'Property')?.value ?? '') : a.name.local;
        const last = prop.slice(prop.lastIndexOf('.') + 1);
        // references on non-color properties (Style="{StaticResource …}") resolve to no color anyway
        if (ext && (isBrushProp(last) || /Color$/.test(last) || /\b(x:Static|Binding)\b/.test(a.value))) markup(ext, a.raw, start);
      } else if (/Color$/.test(a.name.local) && !a.name.prefix) {
        const r = trimmed(start, a.raw);
        if (!done.has(r.start)) literal(r, a.value.trim());
        done.add(r.start);
      }
    }
    if (colorElement(el)) {
      for (const t of el.text) {
        const raw = doc.text.slice(t.start, t.end);
        literal(trimmed(t.start, raw), raw.trim());
      }
    }
  }
  return hits.sort((a, b) => a.start - b.start);
}

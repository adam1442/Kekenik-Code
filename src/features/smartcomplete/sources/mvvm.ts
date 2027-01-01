import { propertyNameFromField } from '@/features/xaml/project/csindex/toolkit';
import type { CsMember } from '@/features/xaml/project/csindex/types';
import type { InpcPattern } from '../index/projectIndex';
import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';
import { convertName } from '../style/model';
import { bare, escapeRe, joinLines, ownerMembers } from './util';

const guessType = (prop: string, element: string, attr: string): string | null => {
  if (/^(?:IsChecked)$/.test(attr)) return 'bool';
  if (/^(?:IsEnabled|IsReadOnly|IsExpanded|IsSelected|IsOpen|IsEditable|IsIndeterminate)$/.test(attr)) return 'bool';
  if (/^(?:Text|Content|Header|Title|ToolTip|Watermark|PlaceholderText)$/.test(attr)) return 'string';
  if (attr === 'Visibility') return 'Visibility';
  if (/^(?:Value|Minimum|Maximum|Width|Height|Opacity|FontSize)$/.test(attr) && /Slider|ProgressBar|ScrollBar|NumericUpDown/.test(element) || /^(?:Opacity|Width|Height)$/.test(attr)) return 'double';
  if (attr === 'SelectedIndex') return 'int';
  if (/^(?:Is|Has|Can|Show|Enable|Allow)[A-Z]/.test(prop)) return 'bool';
  if (/(?:Count|Index|Number)$/.test(prop)) return 'int';
  return null;
};

/** WPF / MVVM: observable properties, commands, dependency properties, properties for bindings that point nowhere. */
export class MvvmSource implements SuggestionSource {
  readonly id = 'mvvm';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    if (!ctx.project || !ctx.type || signal.aborted) { ctx.why?.('not-in-a-type'); return; }
    if (ctx.member) yield* this.midLine(ctx);
    if (!ctx.atStatementStart) { ctx.why?.('not-at-statement-start'); return; }
    if (ctx.member) {
      if (ctx.member.kind === 'ctor' && ctx.member.depth === 0) yield* this.commandInit(ctx);
      return;
    }
    if (!ctx.type.atMemberLevel) return;
    for (const f of [this.dependencyProperty, this.orphanField, this.bindingTarget, this.commandDecl]) {
      if (signal.aborted) return;
      for (const s of f.call(this, ctx)) yield s;
    }
  }

  // ── property text ──
  private propertyLines(ctx: CompletionContext, type: string, name: string, field: string, pat: InpcPattern | null, withField: boolean): string[] {
    const body = ctx.type?.body ?? '';
    const arrow = /\bget\s*=>/.test(body) ? true : /\bget\s*\{\s*return/.test(body) ? false : ctx.style?.['method.body'] !== 'block';
    const u = ctx.unit;
    if (!pat) return [`public ${type} ${name} { get; set; }`];
    const out: string[] = withField ? [`private ${type} ${field};`, ''] : [];
    out.push(`public ${type} ${name}`, '{');
    const get = arrow ? `get => ${field};` : `get { return ${field}; }`;
    if (pat.kind === 'setter') out.push(u + get, u + (arrow ? `set => ${pat.method}(ref ${field}, value);` : `set { ${pat.method}(ref ${field}, value); }`));
    else if (pat.kind === 'reactive') out.push(u + get, u + (arrow ? `set => this.${pat.method}(ref ${field}, value);` : `set { this.${pat.method}(ref ${field}, value); }`));
    else {
      const takesName = !/\b(?:void|bool)\s+\w+\(\s*\)/.test(body.match(new RegExp(`\\b\\w+\\s+${escapeRe(pat.method)}\\s*\\([^)]*\\)`))?.[0] ?? '');
      out.push(u + get, u + 'set', u + '{', `${u}${u}if (Equals(${field}, value))`, `${u}${u}${u}return;`, `${u}${u}${field} = value;`, `${u}${u}${pat.method}(${takesName ? `nameof(${name})` : ''});`, u + '}');
    }
    out.push('}');
    return out;
  }

  private fieldStyle(ctx: CompletionContext): string { return ctx.style?.['name.field'] ?? '_camel'; }

  // ── a private field that has no property yet ──
  private *orphanField(ctx: CompletionContext): Generator<Suggestion> {
    const { info, members } = ownerMembers(ctx);
    if (!info || !ctx.type) return;
    const pat = ctx.project!.inpcFor(info, ctx.type.bases);
    if (!pat) return;
    const names = new Set(members.map((m) => m.name));
    const body = ctx.type.body;
    const fields = info.members.filter((m: CsMember) => m.kind === 'field' && m.source === 'declared' && !m.isStatic && m.access === 'private' && /^(?:_|m_)?[a-z]/.test(m.name) && !m.attrs.length);
    for (const f of fields) {
      const prop = propertyNameFromField(f.name);
      if (!prop || names.has(prop) || !f.type || new RegExp(`\\breadonly\\s+[^;=]*\\b${escapeRe(f.name)}\\b`).test(body)) continue;
      const n = escapeRe(f.name);
      if (new RegExp(`get\\s*(?:=>\\s*|\\{\\s*return\\s+)(?:this\\.)?${n}\\s*;|ref\\s+(?:this\\.)?${n}\\b`).test(body)) continue;
      // a collection / service field is usually deliberately not a property: only simple value-like fields
      if (/^(?:I[A-Z]\w*Service|I\w*Repository|ILogger|Dispatcher|HttpClient)\b/.test(f.type)) continue;
      const near = ctx.before.includes(f.name);
      yield { text: joinLines(this.propertyLines(ctx, f.type, prop, f.name, pat, false), ctx.indent), sourceId: this.id, pattern: 'mvvm.inpc', confidence: near ? 0.9 : 0.8 };
      return;
    }
  }

  // ── Binding in a linked view without a member in this view-model ──
  private *bindingTarget(ctx: CompletionContext): Generator<Suggestion> {
    const { info, members } = ownerMembers(ctx);
    if (!info || !ctx.type) return;
    const views = ctx.project!.viewsOf(ctx.type.name);
    if (!views.length) return;
    const have = new Set(members.map((m) => m.name));
    const seen = new Set<string>();
    const pat = ctx.project!.inpcFor(info, ctx.type.bases);
    for (const v of views) for (const b of v.bindings) {
      if (have.has(b.path) || seen.has(b.path) || new RegExp(`\\b${escapeRe(b.path)}\\b`).test(ctx.type.body)) continue;
      seen.add(b.path);
      if (b.command) {
        const cmd = ctx.project!.commandPattern();
        yield { text: `public ICommand ${b.path} { get; }`, sourceId: this.id, pattern: 'mvvm.bindingCommand', confidence: cmd ? 0.78 : 0.5 };
        return;
      }
      const type = guessType(b.path, b.element, b.prop);
      if (!type) continue; // type unknown ⇒ low confidence ⇒ not shown
      const field = convertName(b.path, this.fieldStyle(ctx));
      yield { text: joinLines(this.propertyLines(ctx, type, b.path, field, pat, true), ctx.indent), sourceId: this.id, pattern: pat ? 'mvvm.bindingProperty' : 'mvvm.bindingPlain', confidence: 0.8 };
      return;
    }
  }

  // ── ICommand for a method that has none ──
  private *commandDecl(ctx: CompletionContext): Generator<Suggestion> {
    const { info, members } = ownerMembers(ctx);
    if (!info || !ctx.type || !ctx.project!.commandPattern()) return;
    if (!ctx.project!.inpcFor(info, ctx.type.bases) && !/(?:ViewModel|VM)$/.test(ctx.type.name)) return;
    const have = new Set(members.map((m) => m.name));
    for (const m of info.members) {
      if (m.kind !== 'method' || m.source !== 'declared' || m.isStatic || m.attrs.length) continue;
      if (/^(?:On|Can|Dispose|Initialize|Load|Update|Refresh|Raise|Set|Notify|Validate)/.test(m.name) && !/^Load\w*Command/.test(m.name) && /^(?:On|Can|Dispose|Raise|Set|Notify|Validate)/.test(m.name)) continue;
      if (!/^(?:void|Task|ValueTask)$/.test(m.type) || m.params.length > 1 || m.params.some((p) => /EventArgs|\bsender\b/.test(p.type + p.name))) continue;
      const cmdName = `${m.name.replace(/Async$/, '')}Command`;
      if (have.has(cmdName)) continue;
      yield { text: `public ICommand ${cmdName} { get; }`, sourceId: this.id, pattern: 'mvvm.commandDecl', confidence: 0.7 };
      return;
    }
  }

  // ── inside a line: accessor bodies, change notification, `XCommand = new |` ──
  private *midLine(ctx: CompletionContext): Generator<Suggestion> {
    const head = ctx.lineBefore.slice(0, ctx.lineBefore.length - ctx.partial.length);
    const after = ctx.lineAfter.trim();
    if (after !== '' && !/^\)?;?$/.test(after)) return;
    const end = (call: boolean): string => (after ? '' : call ? ');' : ';');
    const say = (text: string, pattern: string, confidence: number): Suggestion => ({ text, sourceId: this.id, pattern, confidence });
    const m = ctx.member!;

    const command = /^\s*(\w+Command)\s*=\s*new\s+$/.exec(head);
    if (command && m.kind === 'ctor') {
      for (const s of this.commandInit(ctx, command[1])) { yield { ...s, text: s.text.slice(s.text.indexOf('new ') + 4, after ? -1 : undefined) }; return; }
      return;
    }
    if (/\bPropertyChanged\?\.Invoke\(\s*this\s*,\s*$/.test(head)) {
      const name = m.params.find((p) => p.type.replace('?', '') === 'string');
      if (name) yield say(`new PropertyChangedEventArgs(${name.name})${after.startsWith(')') ? '' : ');'}`, 'mvvm.changedArgs', 0.9);
      return;
    }
    // the property this accessor belongs to, and the field behind it
    const opened: string[] = [];
    for (const line of ctx.before.slice(-1500).split('\n').reverse()) {
      const p = /^\s*public\s+(?:(?:virtual|override|new|required)\s+)*[\w.<>?\[\], ]+?\s+([A-Z]\w*)\s*(?:\{.*)?$/.exec(line);
      if (p) { opened.push(p[1]); break; }
    }
    const property = opened[0];
    if (!property || m.params.length || !/\b(?:get|set)\b/.test(ctx.before.slice(ctx.before.lastIndexOf(property)))) return;
    const field = ownerMembers(ctx).members.find((x) => x.kind === 'field' && !x.isStatic && propertyNameFromField(x.name) === property);
    if (field) {
      const last = ctx.before.slice(ctx.before.lastIndexOf(property));
      const inGet = /\bget\b(?![\s\S]*\bset\b)/.test(last);
      if (/\bget\s*=>\s*$/.test(head) || (inGet && /\breturn\s+$/.test(head))) { yield say(field.name + end(false), 'mvvm.accessorGet', 0.92); return; }
      if (!inGet && /\b(?:SetProperty|RaiseAndSetIfChanged|SetField|Set)\(\s*ref\s+$/.test(head)) { yield say(`${field.name}, value${after ? '' : ');'}`, 'mvvm.accessorSet', 0.92); return; }
      if (!inGet && new RegExp(`^\\s*${escapeRe(field.name)}\\s*=\\s*$`).test(head)) { yield say(`value${end(false)}`, 'mvvm.accessorSet', 0.9); return; }
    }
    // `OnPropertyChanged(|)` — only while the class does not rely on [CallerMemberName] (`OnPropertyChanged()`)
    const raise = /\b((?:On|Raise|Notify)PropertyChanged)\(\s*$/.exec(head);
    if (raise && /\bset\b/.test(ctx.before.slice(ctx.before.lastIndexOf(property))) && !new RegExp(`\\b${raise[1]}\\(\\s*\\)\\s*;`).test(ctx.type!.body.replace(ctx.lineBefore + ctx.lineAfter, ''))) yield say(`nameof(${property})${after ? '' : ');'}`, 'mvvm.nameof', 0.85);
  }

  // ── `SaveCommand = new RelayCommand(Save, CanSave);` in the constructor ──
  private *commandInit(ctx: CompletionContext, only?: string): Generator<Suggestion> {
    const { info } = ownerMembers(ctx);
    // a library command class (`RelayCommand`) has no declaration in the project: this file's own `= new XCommand(` names it
    const used = /=\s*new\s+((?!Async)\w*Command)\s*\(/.exec(ctx.text)?.[1];
    const pat = ctx.project?.commandPattern() ?? (used ? { type: used, generic: false, asyncType: /=\s*new\s+(Async\w*Command)\s*\(/.exec(ctx.text)?.[1] ?? null } : null);
    if (!info || !pat || !ctx.member) { ctx.why?.('no-command-class-known'); return; }
    const body = ctx.text.slice(ctx.member.bodyOpen, ctx.member.bodyClose);
    const lines: string[] = [];
    for (const c of info.members) {
      if (c.kind !== 'property' || !/Command$/.test(c.name) || c.source !== 'declared' || c.canWrite && !/\{\s*get;\s*\}/.test(ctx.type?.body ?? '')) continue;
      if (only ? c.name !== only : new RegExp(`\\b${escapeRe(c.name)}\\s*=`).test(body)) continue;
      const base = c.name.replace(/Command$/, '');
      const m = info.members.find((x) => x.kind === 'method' && (x.name === base || x.name === `${base}Async`));
      if (!m) continue;
      const can = info.members.find((x) => x.kind === 'method' && x.name === `Can${base}` && /bool/.test(x.type));
      const isAsync = /^(?:Task|ValueTask)$/.test(m.type);
      let type = isAsync ? pat.asyncType : pat.type;
      if (!type || (isAsync && !pat.asyncType)) continue;
      if (m.params.length === 1) { if (!pat.generic) continue; type = `${type}<${m.params[0].type}>`; }
      lines.push(`${c.name} = new ${type}(${m.name}${can ? `, ${can.name}` : ''});`);
    }
    if (!lines.length) return;
    yield { text: joinLines(lines.slice(0, 6), ctx.indent), sourceId: this.id, pattern: 'mvvm.commandInit', confidence: 0.86 };
    if (lines.length > 1) yield { text: lines[0], sourceId: this.id, pattern: 'mvvm.commandInit', confidence: 0.84 };
  }

  // ── DependencyProperty: the CLR wrapper for a registration, or the registration for a wrapper ──
  private *dependencyProperty(ctx: CompletionContext): Generator<Suggestion> {
    const body = ctx.type?.body ?? '';
    if (!/DependencyProperty|GetValue\(/.test(body)) return;
    const owner = ctx.type!.name;
    const reg = [...body.matchAll(/DependencyProperty\s+(\w+)Property\s*=\s*DependencyProperty\.Register\(\s*(?:nameof\(\s*(\w+)\s*\)|"(\w+)")\s*,\s*typeof\(([^)]+)\)/g)];
    for (const r of reg) {
      const name = r[2] ?? r[3] ?? r[1];
      if (new RegExp(`public\\s+[\\w<>?.\\[\\], ]+\\s+${escapeRe(name)}\\s*\\{`).test(body)) continue;
      const type = r[4].trim();
      const u = ctx.unit;
      yield { text: joinLines([`public ${type} ${name}`, '{', `${u}get => (${type})GetValue(${name}Property);`, `${u}set => SetValue(${name}Property, value);`, '}'], ctx.indent), sourceId: this.id, pattern: 'mvvm.dpWrapper', confidence: 0.9 };
      return;
    }
    const registered = new Set(reg.map((r) => r[1]));
    for (const g of body.matchAll(/public\s+([\w<>?.\[\], ]+?)\s+(\w+)\s*\{[^{}]*GetValue\(\s*(\w+)Property\s*\)/g)) {
      const [, type, name, dp] = g;
      if (registered.has(dp) || new RegExp(`DependencyProperty\\s+${escapeRe(dp)}Property\\b`).test(body)) continue;
      const u = ctx.unit;
      yield { text: joinLines([`public static readonly DependencyProperty ${dp}Property =`, `${u}DependencyProperty.Register(nameof(${name}), typeof(${type.trim()}), typeof(${owner}), new PropertyMetadata(default(${type.trim()})));`], ctx.indent), sourceId: this.id, pattern: 'mvvm.dpRegister', confidence: 0.88 };
      return;
    }
    void bare;
  }
}

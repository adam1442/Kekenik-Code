import { buildContext } from '../ghost/context';
import { createGate, RoslynCandidates } from '../ghost/gate';
import { GhostOrchestrator, type OrchestratorDeps } from '../ghost/orchestrator';
import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';
import { ProjectIndex } from '../index/projectIndex';
import type { StyleValues } from '../style/model';
import { ArgsSource } from '../sources/args';
import { AssignSource } from '../sources/assign';
import { BodySource } from '../sources/body';
import { LinesSource } from '../sources/lines';
import { GuardSource } from '../sources/guard';
import { MvvmSource } from '../sources/mvvm';
import { NgramSource } from '../sources/ngram';
import { RepeatSource } from '../sources/repeat';

/** `src` contains one `|` (the caret). `files` are other project files (path → text); `xaml` likewise. */
export function ctxAt(src: string, files: Record<string, string> = {}, xaml: Record<string, string> = {}, opts: { index?: ProjectIndex; styleIndent?: string } = {}): CompletionContext {
  const offset = src.indexOf('|');
  const text = src.replace('|', '');
  const index = opts.index ?? new ProjectIndex({ maxBytes: 64 * 1024 * 1024 });
  for (const [p, t] of Object.entries(files)) index.setCs(p, t);
  for (const [p, t] of Object.entries(xaml)) index.setXaml(p, t);
  index.setCs('Current.cs', text, 'v1', { ngram: false });
  const ctx = buildContext({ path: 'Current.cs', text, offset, styleIndent: opts.styleIndent });
  ctx.project = index;
  return ctx;
}

export const on = (): boolean => true;
export const allSources = (): SuggestionSource[] => [new GuardSource(on), new BodySource(on), new RepeatSource(on), new MvvmSource(on), new NgramSource(on), new AssignSource(on), new ArgsSource(on), new LinesSource(on)];

export async function collect(source: SuggestionSource, ctx: CompletionContext): Promise<Suggestion[]> {
  const out: Suggestion[] = [];
  for await (const s of source.provide(ctx, new AbortController().signal)) out.push(s);
  return out;
}

export function orchestrator(over: Partial<OrchestratorDeps> = {}, candidates: RoslynCandidates | null = null): GhostOrchestrator {
  return new GhostOrchestrator({ sources: allSources, delayMs: () => 0, gate: createGate({ candidates }), ...over });
}
export async function suggest(src: string, files: Record<string, string> = {}, over: Partial<OrchestratorDeps> = {}, xaml: Record<string, string> = {}): Promise<Suggestion[]> {
  const ctx = ctxAt(src, files, xaml);
  return orchestrator(over).suggest(ctx, new AbortController().signal);
}

export const ALLMAN: StyleValues = { 'brace.control': 'nl', 'brace.decl': 'nl', 'single.guard': 'braced', 'single.body': 'braced', 'null.check': 'is', indent: 's4', 'paren.control': 'none', 'kw.space': 'space' };
export const KR: StyleValues = { 'brace.control': 'same', 'brace.decl': 'same', 'single.guard': 'braced', 'single.body': 'braced', 'null.check': 'eq', indent: 's2', 'paren.control': 'none', 'kw.space': 'space' };
export const COMPACT: StyleValues = { 'single.guard': 'sameLine', 'single.body': 'sameLine', 'null.check': 'eq', indent: 'tab', 'brace.control': 'nl' };

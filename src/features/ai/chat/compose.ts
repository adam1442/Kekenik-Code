/** Builds the request of one answer: prompt, project facts, relevant notes and history inside the model's budget. */
import { describeTarget, targetOf } from '../dotnet/target';
import { knowledgeText, selectKnowledge } from '../dotnet/knowledge';
import { activePrompt } from '../dotnet/prompt';
import { inputBudget, planRequest, type Plan } from '../project/budget';
import type { MapProject } from '../project/awareness';
import type { RefHost } from '../refs/resolve';
import type { Candidate } from '../remote/types';
import type { ChatMsg } from './types';

export interface ComposeDeps {
  host?: RefHost;
  savedPrompt(): Promise<unknown>;
  /** Models in the order they would be tried. */
  chain(): Promise<Candidate[]>;
  /** `false` = no knowledge notes. */
  knowledge?(): boolean;
}

/** Budget of the pinned model, or of the one `auto` tries first. */
export function budgetFor(chain: Candidate[], model: string): number {
  const c = model === 'auto' ? chain[0] : chain.find((x) => `${x.provider}/${x.model}` === model);
  if (!c) return inputBudget();
  const own = c.def.modelLimits?.find((m) => { try { return new RegExp(m.match, 'i').test(c.model); } catch { return false; } });
  return inputBudget({ context: c.def.context ?? (c.provider === 'local' ? 4096 : 32_000), tpm: own?.tpm ?? c.def.limits?.tpm });
}

/** The projects owning the files that are attached; all of them when that cannot be told. */
export function relevantProjects(projects: MapProject[], labels: string[]): MapProject[] {
  const owners = new Set<MapProject>();
  for (const label of labels) {
    const file = label.toLowerCase();
    const hit = projects.filter((p) => p.dir && file.startsWith(`${p.dir.toLowerCase()}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (hit) owners.add(hit);
  }
  return owners.size ? [...owners] : projects;
}

export async function composePlan(deps: ComposeDeps, history: ChatMsg[], model: string): Promise<Plan> {
  const [saved, chain] = await Promise.all([deps.savedPrompt().catch(() => undefined), deps.chain().catch(() => [])]);
  const question = [...history].reverse().find((m) => m.role === 'user');
  const attachments = question?.attachments ?? [];
  const labels = [...attachments.map((a) => a.label), ...(deps.host?.active() ? [deps.host.active()!.path.replace(/\\/g, '/')] : [])];
  const target = targetOf(relevantProjects(deps.host?.projects() ?? [], labels));
  // The question and a little of the code decide which notes are relevant.
  const query = `${question?.content ?? ''}\n${attachments.filter((a) => !a.auto).map((a) => a.text.slice(0, 2000)).join('\n')}`;
  const notes = deps.knowledge?.() === false ? [] : selectKnowledge(query, target);
  return planRequest({
    system: activePrompt(saved).text,
    history,
    budget: budgetFor(chain, model),
    extras: [
      { label: 'Project facts', kind: 'project', text: describeTarget(target) },
      ...(notes.length ? [{ label: `Notes: ${notes.map((n) => n.title).join(', ')}`, kind: 'knowledge', text: knowledgeText(notes) }] : []),
    ],
  });
}

import { describe, expect, it } from 'vitest';
import { describeTarget, targetOf } from '../dotnet/target';
import { KNOWLEDGE, selectKnowledge } from '../dotnet/knowledge';
import { activePrompt, DEFAULT_PROMPT, PROMPT_VERSION } from '../dotnet/prompt';
import { estimateTokens } from '../context';
import type { ChatMsg } from '../chat/types';
import { inputBudget, planRequest } from './budget';
import { filesMentioned, relatedByName, solutionMap, viewModelsOf } from './awareness';

const project = (tfm: string, langVersion?: string, packages: string[] = []) => targetOf([{ name: 'App', targetFrameworks: tfm.split(';'), langVersion, wpf: true, packages }]);
const ids = (q: string, t: ReturnType<typeof project>) => selectKnowledge(q, t).map((e) => e.id);

describe('target and knowledge by TFM', () => {
  it('reads C# from TFM and LangVersion, weakest target first', () => {
    expect(project('net11.0-windows').csharp).toBe(15);
    expect(project('net8.0-windows').csharp).toBe(12);
    expect(project('net48').csharp).toBe(7.3);
    expect(project('net11.0;net8.0')).toMatchObject({ net: 8, csharp: 12 });
    expect(project('net11.0', '12').csharp).toBe(12);
    expect(project('net8.0', 'preview')).toMatchObject({ csharp: 12, preview: true });
    expect(targetOf([])).toMatchObject({ known: false });
  });
  it('never offers features the project cannot compile', () => {
    const question = 'union closed extension indexer labeled break runtime async EF Core unsafe pointer collection expression ThemeMode';
    for (const tfm of ['net48', 'netstandard2.0', 'net8.0-windows']) expect(ids(question, project(tfm)), tfm).toEqual([]);
    expect(describeTarget(project('net8.0'))).toMatch(/C# 12[\s\S]*Never use[\s\S]*union types/);
    expect(describeTarget(project('net11.0'))).not.toMatch(/Never use/);
    expect(selectKnowledge(question, targetOf([]))).toEqual([]);
  });
  it('injects only what the question is about', () => {
    const t = project('net11.0-windows', undefined, ['Microsoft.EntityFrameworkCore.SqlServer']);
    expect(ids('چطور از union استفاده کنم؟', t)).toEqual(['union']);
    expect(ids('my DbContext migration fails', t)).toEqual(['ef11']);
    expect(ids('breakpoint is not hit', t)).toEqual([]);
    expect(ids('unsafe pointer', t)).toEqual([]); // preview only
    expect(ids('my DbContext migration fails', project('net11.0'))).toEqual([]);
    expect(KNOWLEDGE.every((e) => e.source.startsWith('https://learn.microsoft.com/'))).toBe(true);
  });
  it('keeps an edited prompt and knows it is older', () => {
    expect(activePrompt(undefined).text).toBe(DEFAULT_PROMPT);
    expect(activePrompt({ version: PROMPT_VERSION - 1, text: 'mine' })).toEqual({ text: 'mine', edited: true, outdated: true });
  });
});

const user = (content: string, attachments: ChatMsg['attachments'] = []): ChatMsg => ({ id: content.slice(0, 8), role: 'user', content, at: 0, attachments });
const file = (label: string, text: string, auto = false) => ({ id: label, kind: 'file' as const, label, text, auto });

describe('token budget', () => {
  it('follows the model window and its per-minute limit', () => {
    expect(inputBudget({ context: 128_000 })).toBe(24_000);
    expect(inputBudget({ context: 8192 })).toBe(4915);
    expect(inputBudget({ context: 128_000, tpm: 6000 })).toBe(4500);
    expect(inputBudget({ context: 1000 })).toBe(1500);
  });
  it('stays inside, keeps picked files before automatic ones and reports it', () => {
    const big = 'int value = 1;\n'.repeat(2000);
    const history = [user('old '.repeat(3000)), { id: 'a', role: 'assistant' as const, content: 'old answer', at: 0 }, user('question', [file('auto.cs', big, true), file('picked.cs', big)])];
    const plan = planRequest({ system: 'S', history, budget: 3000, extras: [{ label: 'Notes', kind: 'knowledge', text: 'n'.repeat(9000) }] });
    expect(plan.usedTokens).toBeLessThanOrEqual(3000);
    expect(plan.items.map((i) => [i.label, i.state])).toEqual([['System prompt', 'full'], ['Your message', 'full'], ['picked.cs', 'cut'], ['auto.cs', 'dropped'], ['Notes', 'dropped']]);
    expect(estimateTokens(plan.messages.map((m) => m.content).join(''))).toBeLessThanOrEqual(3010);
    expect(plan.messages.at(-1)!.content).toContain('question');
  });
  it('redacts the message, attachments and history', () => {
    const secret = `ghp_${'x1'.repeat(18)}`;
    const plan = planRequest({ system: 'S', history: [user(`old ${secret}`), user(`new ${secret}`, [file('a.cs', `var k = "${secret}";`)])], budget: 5000 });
    expect(JSON.stringify(plan.messages)).not.toContain(secret);
    expect(plan.redactions).toBe(2);
  });
});

describe('project awareness', () => {
  const files = ['App/Views/MainView.xaml', 'App/Views/MainView.xaml.cs', 'App/ViewModels/MainViewModel.cs', 'App/obj/MainView.g.cs', 'Lib/OrderService.cs'];
  it('pairs views and view models', () => {
    expect(relatedByName('App/Views/MainView.xaml', files)).toEqual(['App/Views/MainView.xaml.cs', 'App/ViewModels/MainViewModel.cs']);
    expect(relatedByName('App/ViewModels/MainViewModel.cs', files)).toEqual(['App/Views/MainView.xaml']);
    expect(viewModelsOf('<Window d:DataContext="{d:DesignInstance Type=vm:ShellModel}"><DataTemplate DataType="{x:Type vm:Row}"/>')).toEqual(['ShellModel', 'Row']);
  });
  it('finds mentioned files and maps the solution', () => {
    expect(filesMentioned('why does OrderService throw?', files)).toEqual(['Lib/OrderService.cs']);
    const map = solutionMap([{ name: 'App', dir: 'App', targetFrameworks: ['net8.0-windows'], kind: 'wpf', references: ['Lib'], packages: [] }], files);
    expect(map).toContain('## App [wpf] net8.0-windows');
    expect(map).toContain('- Views/MainView.xaml');
    expect(map).not.toContain('obj/');
  });
});

// @vitest-environment jsdom
/**
 * Binding Errors panel: the XAML analysis finds missing properties and Command problems without running the app.
 */
import { describe, expect, it } from 'vitest';
import { applyStaticFindings, clearAll, getGroup, listGroups, useBindingErrors } from '@/features/bindingErrors/store';
import { explain, titleOf } from '@/features/bindingErrors/explanations';
import { scanProjects } from '@/features/bindingErrors/staticScan';
import type { WpfRuntime } from '@/features/xaml/project/runtime/service';
import { buildProject, session } from './checks/xaml/project/harness';

const NS = 'xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" xmlns:d="http://schemas.microsoft.com/expression/blend/2008" xmlns:vm="clr-namespace:WpfDemo.ViewModels"';

const VM = `using System.Windows.Input;
using CommunityToolkit.Mvvm.Input;
namespace WpfDemo.ViewModels
{
    public partial class MainViewModel
    {
        public string Title { get; set; }
        public ICommand SaveCommand { get; }
        public IRelayCommand<string> OpenCommand { get; }
        public void Refresh() { }
        [RelayCommand] private void Delete() { }
        public ICommand LegacyCommand => null;
        public string Notes { get; set; }
    }
}
`;

const VIEW = `<Window ${NS} x:Class="WpfDemo.MainWindow" d:DataContext="{d:DesignInstance Type=vm:MainViewModel}">
  <StackPanel>
    <TextBlock x:Name="ok" Text="{Binding Title}" />
    <TextBlock x:Name="typo" Text="{Binding Titel}" />
    <Button Command="{Binding SaveCommand}" />
    <Button Command="{Binding DeleteCommand}" />
    <Button x:Name="missing" Command="{Binding ExportCommand}" />
    <Button x:Name="typoCmd" Command="{Binding SaveComand}" />
    <Button x:Name="method" Command="{Binding Refresh}" />
    <Button x:Name="str" Command="{Binding Notes}" />
    <Button Command="{Binding OpenCommand}" CommandParameter="x" />
    <Button Command="{Binding Path=LegacyCommand}" />
    <TextBlock Text="{Binding Text, ElementName=nowhere}" />
  </StackPanel>
</Window>
`;

async function scan(files: Record<string, string>) {
  const p = buildProject(files);
  const s = session(p);
  const rt = { allProjects: () => [p], catalog: s.cat } as unknown as WpfRuntime;
  return scanProjects(rt, { maxFiles: 100, cancelled: () => false });
}

describe('binding errors: XAML analysis', () => {
  it('reports missing properties and command problems, and nothing else', async () => {
    const r = await scan({ 'ViewModels/MainViewModel.cs': VM, 'MainWindow.xaml': VIEW });
    const by = (name: string) => r.findings.find((f) => f.targetName === name || f.path === name);
    const summary = r.findings.map((f) => `${f.kind}:${f.path || f.failedMember}`).sort();
    expect(summary).toEqual([
      'command-invalid:Notes',
      'command-invalid:Refresh',
      'command-not-found:ExportCommand',
      'command-not-found:SaveComand',
      'path-not-found:Titel',
      'source-not-found:Text',
    ]);
    expect(by('Titel')?.message).toContain("Did you mean 'Title'?");
    expect(by('SaveComand')?.message).toContain("Did you mean 'SaveCommand'?");
    expect(by('Refresh')?.message).toContain('method');
    expect(by('ExportCommand')?.location.line).toBe(7);
    expect(by('ExportCommand')?.targetProperty).toBe('Command');
    expect(r.files).toBe(1);
  });

  it('groups findings and counts them in the store', async () => {
    const r = await scan({ 'ViewModels/MainViewModel.cs': VM, 'MainWindow.xaml': VIEW });
    applyStaticFindings([...r.findings, ...r.findings], { state: 'done', files: 1, at: Date.now(), ms: 1 });
    const groups = listGroups();
    expect(groups).toHaveLength(6);
    expect(groups.every((g) => g.origin === 'static' && g.count === 2 && g.locations.length === 2)).toBe(true);
    expect(useBindingErrors.getState().staticCount).toBe(12);
    const cmd = groups.find((g) => g.kind === 'command-not-found' && g.path === 'ExportCommand')!;
    expect(getGroup(cmd.key)).toBe(cmd);
    expect(titleOf({ ...cmd, level: 'Error', noise: false, raw: '' })).toBe('Command “ExportCommand” not found on MainViewModel → Button “missing”.Command');
    expect(explain(cmd)).toContain('ICommand');
    clearAll(true, true);
    expect(listGroups()).toHaveLength(6); // static findings survive "clear runtime errors"
    clearAll();
    expect(listGroups()).toHaveLength(0);
  });

  it('explains a runtime Command binding failure as a command problem', () => {
    const text = explain({ kind: 'path-not-found', number: 40, targetProperty: 'Command' });
    expect(text).toContain('Command binding');
  });
});

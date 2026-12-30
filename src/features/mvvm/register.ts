import { registerAction } from '@/actions/registry';
import { startOnFirstLanguage } from '@/features/editor/service/startOnFirstLanguage';
import { EditorService } from '@/features/editor/service/EditorService';
import { registerSettings } from '@/features/settings/registry';
import type { SettingDefinition } from '@/features/settings/types';
import { notify } from '@/state/notifications.store';

/**
 * Registers this feature. Called by the built-in plugin `kekenik.mvvm` (src/plugins/builtin) inside a registration scope,
 * so everything registered here is undone when the plugin is disabled.
 */
export function register(): void {
  const CAT = ['Editor', 'MVVM Refactorings'];
  const b = (key: string, def: boolean, title: string, description: string): SettingDefinition => ({ key, type: 'boolean', default: def, title, description, category: CAT, scope: 'app' });
  /** `refactor.mvvm.*` */
  registerSettings([
    b('refactor.mvvm.enabled', true, 'Offer MVVM refactorings', 'INotifyPropertyChanged, [ObservableProperty], [RelayCommand], ObservableCollection and partial class actions in the lightbulb and Refactor This (C# files). Skipped for files over 400 KB.'),
    b('refactor.mvvm.preview', true, 'Confirm multi-edit refactorings', 'Show the list of changes before an action that edits several places (interface + members + usings, …).'),
    b('refactor.mvvm.commandCanExecute', true, 'Wire CanExecute automatically', 'When a method CanXxx / property CanXxx exists next to Xxx, “Create command” uses it as the CanExecute predicate.'),
  ]);

  const TITLES: [string, string][] = [
    ['inpc.implement', 'Implement INotifyPropertyChanged'], ['inpc.convertProperty', 'Convert Auto-Property to INPC Property'], ['inpc.toAuto', 'Convert INPC Property to Auto-Property'],
    ['toolkit.toObservable', 'Convert Property to [ObservableProperty]'], ['toolkit.fromObservable', 'Convert [ObservableProperty] to Property'],
    ['command.create', 'Create [RelayCommand] from Method'], ['command.createPlain', 'Create ICommand Property from Method'], ['command.relayClass', 'Create RelayCommand Class'],
    ['collection.create', 'Generate ObservableCollection Property from Selected Type'], ['partial.add', 'Add partial to Class'],
  ];

  // Monaco's provider is registered lazily, when the first C# document opens.
  startOnFirstLanguage('csharp', async () => {
    const [loader, provider] = await Promise.all([import('@/features/editor/monaco/loader'), import('./provider')]);
    return provider.registerMvvmProvider(await loader.loadMonaco());
  }, 'mvvm');

  TITLES.forEach(([id, title], i) => registerAction({
    id: `refactor.mvvm.${id}`, title, category: 'Refactor', aliases: ['mvvm', 'viewmodel', 'inpc', 'toolkit'], when: 'editorFocus',
    menu: { path: ['Refactor', 'MVVM'], order: 10 + i, group: 'mvvm' },
    run: async () => {
      const ed = EditorService.activeEditor;
      const model = ed?.getModel();
      const sel = ed?.getSelection();
      if (!ed || !model || !sel || model.getLanguageId() !== 'csharp') return;
      const a = await import('./apply');
      const s = model.getOffsetAt(sel.getStartPosition());
      const e = model.getOffsetAt(sel.getEndPosition());
      if (!a.offersFor(model, s, e).some((o) => o.id === id)) { notify({ kind: 'info', title: title, message: 'Not applicable at the caret.', timeoutMs: 2500 }); return; }
      await a.runMvvm(model, id, s, e);
    },
  }));

}

/** Always loaded and tiny: the editor's ways into the chat (actions, context menu, lightbulb). */
import { registerAction } from '@/actions/registry';
import { registerEditorMenuContributor } from '@/features/editor/monaco/editorMenu';
import { EditorService } from '@/features/editor/service/EditorService';
import { menuSeparator } from '@/ui/menuStore';
import { askFromEditor, registerAiCodeActions } from './codeActions';

for (const [mode, id, title] of [['add', 'ai.chat.addSelection', 'Add to AI Chat'], ['explain', 'ai.chat.explain', 'Explain with AI'], ['fix', 'ai.chat.fix', 'Fix with AI']] as const) {
  registerAction({ id, title, category: 'AI', run: () => askFromEditor(mode) });
}

registerEditorMenuContributor((ed) => [
  menuSeparator('ai'),
  { id: 'ai-add', label: 'Add to AI Chat', run: () => askFromEditor('add', ed) },
  { id: 'ai-explain', label: 'Explain with AI', run: () => askFromEditor('explain', ed) },
  { id: 'ai-fix', label: 'Fix with AI', run: () => askFromEditor('fix', ed) },
]);

let codeActions = false;
EditorService.registerEditorContribution((_editor, monaco) => {
  if (codeActions) return;
  codeActions = true;
  registerAiCodeActions(monaco);
});

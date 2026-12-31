/**
 * Always loaded and tiny: the tool window, its actions and one setting. The panel, the router and the store are lazy
 * chunks that are fetched the first time the window is shown.
 */
import { registerAction } from '@/actions/registry';
import { registerSettings } from '@/features/settings/registry';
import { toolWindows } from '@/shell/toolWindows';
import { useLayout } from '@/state/layout.store';
import { useSettings } from '@/state/settings.store';

export const FONT_SIZE_KEY = 'ai.chat.fontSize';

registerSettings([
  {
    key: FONT_SIZE_KEY, type: 'number', default: 13, min: 11, max: 24, step: 1, unit: 'px', scope: 'app',
    title: 'Chat font size', description: 'Text size of the AI chat panel.', category: ['AI', 'Chat'],
  },
]);

export function chatFontSize(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(24, Math.max(11, value)) : 13;
}

export function zoomChat(step: number): void {
  const s = useSettings.getState();
  s.setValue(FONT_SIZE_KEY, chatFontSize(chatFontSize(s.values[FONT_SIZE_KEY]) + step));
}

let focusRequested = false;
export function requestFocus(): void {
  focusRequested = true;
}
/** `true` once after the shortcut or "New AI Chat" opened the panel. */
export function takeFocusRequest(): boolean {
  const was = focusRequested;
  focusRequested = false;
  return was;
}

toolWindows.register({
  id: 'ai-chat', title: 'AI Chat', category: 'Code', icon: 'chat', anchor: 'right', stripeGroup: 'top', defaultSize: 360,
  defaultVisible: true, description: 'Ask about your code (Ctrl+Alt+I).',
  component: () => import('./ChatPanel'),
  optionsMenu: () => [
    { id: 'ai-zoom-in', label: 'Larger Text', run: () => zoomChat(1) },
    { id: 'ai-zoom-out', label: 'Smaller Text', run: () => zoomChat(-1) },
  ],
});

registerAction({
  id: 'ai.chat.toggle', title: 'AI Chat', category: 'Tool Windows', defaultKeys: ['Ctrl+Alt+I'],
  run: () => {
    focusRequested = useLayout.getState().active.right !== 'ai-chat';
    useLayout.getState().toggleToolWindow('ai-chat');
  },
});

registerAction({
  id: 'ai.chat.new', title: 'New AI Chat', category: 'AI',
  run: async () => {
    focusRequested = useLayout.getState().active.right !== 'ai-chat';
    useLayout.getState().showToolWindow('ai-chat');
    const { chatStore } = await import('./services');
    chatStore().getState().newChat();
  },
});

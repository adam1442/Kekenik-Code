/** The general AI settings. Tiny and always loaded: definitions and readers only. */
import type { SettingDefinition } from '@/features/settings/types';

const PAGE = ['AI', 'General'];
let order = 0;
const def = (key: string, type: SettingDefinition['type'], dflt: unknown, title: string, description: string, extra: Partial<SettingDefinition> = {}): SettingDefinition => ({
  key, type, default: dflt, title, description, category: PAGE, scope: 'app', order: order++, ...extra,
});

export const GENERAL_DEFS: SettingDefinition[] = [
  def('ai.enabled', 'boolean', true, 'Enable AI features', 'Master switch for the chat, inline edit, providers and the local model. Off: nothing is sent and nothing AI runs.'),
  def('ai.chat.defaultMode', 'enum', 'ask', 'Default chat mode', 'The mode a new chat starts in.', { enum: ['ask', 'edit', 'agent'], enumLabels: { ask: 'Ask', edit: 'Edit', agent: 'Agent' } }),
  def('ai.chat.temperature', 'number', -1, 'Temperature', 'Lower is more predictable. -1 = the provider’s own default.', { min: -1, max: 2, step: 0.1 }),
  def('ai.chat.maxTokens', 'number', 0, 'Maximum answer length', '0 = the provider’s own default.', { min: 0, max: 65536, step: 256, unit: 'tokens' }),
  def('ai.chat.autoContext', 'boolean', true, 'Add context automatically', 'New chats attach the active file. You can still remove it for one message.'),
  def('ai.chat.dotnetKnowledge', 'boolean', true, 'Add .NET / WPF knowledge notes', 'Short built-in notes that match the question are sent with it.'),
  def('ai.chat.history', 'enum', 'forever', 'Keep chat history', 'Older chats are deleted when the chat list is loaded. “Do not save” keeps new messages in memory only.', {
    enum: ['forever', '90', '30', '7', 'off'], enumLabels: { forever: 'Forever', '90': '90 days', '30': '30 days', '7': '7 days', off: 'Do not save' },
  }),
];

type Values = Record<string, unknown>;

export const aiEnabled = (v: Values): boolean => v['ai.enabled'] !== false;

export function chatDefaults(v: Values): { temperature?: number; maxTokens?: number } {
  const t = v['ai.chat.temperature'];
  const m = v['ai.chat.maxTokens'];
  return {
    temperature: typeof t === 'number' && t >= 0 && t <= 2 ? t : undefined,
    maxTokens: typeof m === 'number' && m >= 1 ? Math.min(65536, Math.floor(m)) : undefined,
  };
}

export const defaultMode = (v: Values): 'ask' | 'edit' | 'agent' => {
  const m = v['ai.chat.defaultMode'];
  return m === 'edit' || m === 'agent' ? m : 'ask';
};
export const autoContext = (v: Values): boolean => v['ai.chat.autoContext'] !== false;
export const dotnetKnowledge = (v: Values): boolean => v['ai.chat.dotnetKnowledge'] !== false;
export const historyMode = (v: Values): string => String(v['ai.chat.history'] ?? 'forever');

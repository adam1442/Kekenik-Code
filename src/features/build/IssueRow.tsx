import { memo } from 'react';
import { writeClipboard } from '@/ui/clipboard';
import { menuSeparator, showContextMenu } from '@/ui/menuStore';
import { UiIcon } from '@/ui/icons/UiIcon';
import type { DiagSeverity } from './msbuildParser';
import '../dotnet/tools.css';

export const SEV_ICON = { error: 'error', warning: 'warning', info: 'info' } as const;

export interface IssueRowProps {
  severity: DiagSeverity;
  message: string;
  code?: string;
  location?: string;
  tooltip?: string;
  onOpen?(): void;
  /** Adds the AI entries to the context menu. */
  onAsk?(mode: 'add' | 'fix' | 'explain'): void;
}

/** One diagnostic line: severity icon, message, code, `file:line` — shared by Build and Problems. */
export const IssueRow = memo(function IssueRow({ severity, message, code, location, tooltip, onOpen, onAsk }: IssueRowProps) {
  return (
    <div
      className="kc-row"
      data-tooltip={tooltip ?? message}
      data-tooltip-side="top"
      onDoubleClick={onOpen}
      onContextMenu={(e) =>
        showContextMenu(e, [
          { id: 'open', label: '&Jump to Source', icon: 'locate', disabled: !onOpen, run: () => onOpen?.() },
          ...(onAsk
            ? [
                menuSeparator('ai'),
                { id: 'ai-fix', label: 'Fix with AI', run: () => onAsk('fix') },
                { id: 'ai-explain', label: 'Explain with AI', run: () => onAsk('explain') },
                { id: 'ai-add', label: 'Add to AI Chat', run: () => onAsk('add') },
              ]
            : []),
          menuSeparator('s1'),
          { id: 'cm', label: 'Copy &Message', icon: 'copy', run: () => void writeClipboard(message) },
          { id: 'cc', label: 'Copy &Code', disabled: !code, run: () => void writeClipboard(code ?? '') },
          { id: 'cl', label: 'Copy &Location', disabled: !location, run: () => void writeClipboard(location ?? '') },
          { id: 'ca', label: 'Copy &Full Text', run: () => void writeClipboard([code, message, location].filter(Boolean).join(' ')) },
        ])
      }
    >
      <UiIcon name={SEV_ICON[severity]} size={14} className={`kc-sev-${severity}`} />
      <span className="kc-msg">{message}</span>
      {code ? <span className="kc-code">{code}</span> : null}
      {location ? <span className="kc-loc">{location}</span> : null}
    </div>
  );
});

export const fileName = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
export const locationOf = (file?: string, line?: number, col?: number): string | undefined => (file ? `${fileName(file)}${line ? `:${line}${col ? `:${col}` : ''}` : ''}` : undefined);

/**
 * Markdown of an answer: the safe shared renderer (tokens only, no HTML, no images) with per-block Persian direction,
 * isolated identifiers and Monaco-coloured code blocks. While streaming, finished blocks are memoised and only the
 * last one is parsed again.
 */
import { Fragment, memo, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { loadMonaco } from '@/features/editor/monaco/loader';
import { themeForApp } from '@/features/editor/monaco/themes';
import { writeClipboard } from '@/ui/clipboard';
import { Markdown } from '@/ui/markdown/Markdown';
import { useChatApply } from './apply';
import { directionOf, splitTechnical } from './bidi';
import { insertAtCursor, newFileFromCode, openLocation } from './editorBridge';
import { findLocations, type FileLocation } from '../refs/parse';

const MAX_COLOURED = 50_000;

function technical(text: string, key: string): ReactNode {
  const runs = splitTechnical(text);
  if (!runs.some((r) => r.technical)) return text;
  return runs.map((r, i) => (r.technical ? <bdi key={`${key}-${i}`} dir="ltr" className="chat-tech">{r.text}</bdi> : r.text));
}

const openFound = (l: FileLocation): void => void openLocation(l.path, l.line, l.column);

/** Isolates identifiers and turns `File.cs:42` into a link. */
export function isolate(text: string): ReactNode {
  const found = findLocations(text);
  if (!found.length) return technical(text, 't');
  const out: ReactNode[] = [];
  let at = 0;
  for (const [i, l] of found.entries()) {
    out.push(<Fragment key={`p${i}`}>{technical(text.slice(at, l.start), `p${i}`)}</Fragment>);
    out.push(<button key={`l${i}`} type="button" className="chat-link chat-location" dir="ltr" onClick={(e) => { e.preventDefault(); e.stopPropagation(); openFound(l); }}>{text.slice(l.start, l.end)}</button>);
    at = l.end;
  }
  out.push(<Fragment key="rest">{technical(text.slice(at), 'rest')}</Fragment>);
  return out;
}

/** Inline code that is a location (`Foo.cs:12`) opens it too. */
function onInlineCode(e: MouseEvent<HTMLDivElement>): void {
  const code = (e.target as HTMLElement).closest('code.md-code-inline');
  const [found] = code ? findLocations(code.textContent ?? '') : [];
  if (found) openFound(found);
}

/**
 * Splits at blank lines that certainly end a block: not inside a fence, and not before something that could continue
 * a list (an indented line or another item).
 */
export function splitBlocks(source: string): string[] {
  const lines = source.split('\n');
  const out: string[] = [];
  let start = 0;
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]!)?.[1];
    if (mark) {
      if (!fence) fence = mark;
      else if (mark[0] === fence[0] && mark.length >= fence.length && lines[i]!.trim() === mark) fence = null;
      continue;
    }
    const next = lines[i + 1];
    if (!fence && !lines[i]!.trim() && next?.trim() && !/^(\s|[-*+]\s|\d+[.)]\s)/.test(next)) {
      out.push(lines.slice(start, i + 1).join('\n'));
      start = i + 1;
    }
  }
  out.push(lines.slice(start).join('\n'));
  return out;
}

function useColoured(code: string, language: string, enabled: boolean): string | null {
  const [result, setResult] = useState<{ code: string; html: string } | null>(null);
  useEffect(() => {
    if (!enabled || !language || code.length > MAX_COLOURED) return;
    let live = true;
    void (async () => {
      try {
        const monaco = await loadMonaco();
        const wanted = language.toLowerCase();
        const known = monaco.languages.getLanguages().find((l) => l.id === wanted || l.aliases?.some((a) => a.toLowerCase() === wanted) || l.extensions?.includes(`.${wanted}`));
        if (!known) return;
        monaco.editor.setTheme(themeForApp());
        // Monaco escapes the code itself: the result only contains its own token spans.
        const html = await monaco.editor.colorize(code, known.id, { tabSize: 4 });
        if (live) setResult({ code, html });
      } catch {
        /* plain text stays */
      }
    })();
    return () => { live = false; };
  }, [code, language, enabled]);
  return result && result.code === code ? result.html : null;
}

export interface CodeActions {
  chatId: string;
  messageId: string;
  onProblem(message: string): void;
}

export const ChatCodeBlock = memo(function ChatCodeBlock({ code, language, pathHint, live, actions }: { code: string; language: string; pathHint?: string; live: boolean; actions?: CodeActions }) {
  const html = useColoured(code, language, !live);
  const apply = useChatApply((s) => s.handler);
  const [copied, setCopied] = useState(false);
  const report = (e: unknown): void => actions?.onProblem(e instanceof Error ? e.message : String(e));
  return (
    <div className="md-code-block chat-code" dir="ltr">
      <div className="md-code-head">
        <span className="md-code-lang">{language || 'text'}{pathHint ? ` · ${pathHint}` : ''}</span>
        <span className="chat-code-actions">
          <button type="button" className="md-copy" onClick={() => void writeClipboard(code).then(setCopied)}>{copied ? 'Copied' : 'Copy'}</button>
          <button type="button" className="md-copy" title="Insert at cursor" disabled={live} onClick={() => { const problem = insertAtCursor(code); if (problem) actions?.onProblem(problem); }}>Insert</button>
          <button type="button" className="md-copy" title="Save as a new file" disabled={live} onClick={() => void newFileFromCode(code, language).catch(report)}>New file</button>
          <button
            type="button" className="md-copy" disabled={live || !apply || !actions}
            title={apply ? 'Preview and apply this change' : 'Apply is not available yet'}
            onClick={() => { if (apply && actions) void apply({ code, language, pathHint, chatId: actions.chatId, messageId: actions.messageId }).catch(report); }}
          >Apply</button>
        </span>
      </div>
      <pre className="md-pre" dir="ltr" tabIndex={0}>
        {html === null ? <code>{code}</code> : <code dangerouslySetInnerHTML={{ __html: html }} />}
      </pre>
    </div>
  );
});

const Block = memo(function Block({ source, live, actions, onOpenLink }: { source: string; live: boolean; actions?: CodeActions; onOpenLink(url: string): void }) {
  const renderCode = useMemo(
    () => (code: string, language: string, info: string) => (
      <ChatCodeBlock code={code} language={language} pathHint={info.trim().split(/\s+/)[1]} live={live} actions={actions} />
    ),
    [live, actions],
  );
  return <Markdown source={source} dirOf={directionOf} renderText={isolate} renderCode={renderCode} noImages onOpenLink={onOpenLink} />;
});

export const ChatMarkdown = memo(function ChatMarkdown({ source, streaming, actions, onOpenLink }: { source: string; streaming: boolean; actions?: CodeActions; onOpenLink(url: string): void }) {
  const blocks = useMemo(() => splitBlocks(source), [source]);
  return (
    <div className="chat-md" onClick={onInlineCode}>
      {blocks.map((block, i) => (
        <Block key={i} source={block} live={streaming && i === blocks.length - 1} actions={actions} onOpenLink={onOpenLink} />
      ))}
    </div>
  );
});

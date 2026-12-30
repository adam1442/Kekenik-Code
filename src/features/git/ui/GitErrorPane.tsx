import { Button } from '@/ui/Button';
import { GitError } from '../types';

/** What git itself said (stderr) when there is something, otherwise the error message. */
export const gitErrorText = (e: unknown): string => (e instanceof GitError && e.stderr.trim()) || (e instanceof Error ? e.message : String(e));

/** A failed load inside a dialog: never disguise it as an empty result or an endless “Loading…”. */
export function GitErrorPane({ title, message, onRetry }: { title: string; message: string; onRetry(): void }) {
  return (
    <div className="pad" role="alert">
      <div className="git-error-text">{title}</div>
      <pre className="git-error-pre git-error-text" dir="auto">{message}</pre>
      <Button onClick={onRetry}>Retry</Button>
    </div>
  );
}

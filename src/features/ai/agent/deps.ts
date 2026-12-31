/** What Edit / Agent turns need from the app. `appHost.ts` is the real one; tests pass fakes. */
import type { ChangeIo } from './changes';
import type { ToolHost } from './tools';

export interface AgentDeps {
  host: ToolHost;
  io: ChangeIo;
  /** The user's coding habits for this file, as prompt lines; '' when nothing is known. */
  style(path: string | undefined, text: string): string;
  /** Current errors of these files, one line each. */
  errors(paths: string[]): string[];
  /** Waits until the language server has had time to report on applied files. */
  settle(): Promise<void>;
  activePath(): string | undefined;
}

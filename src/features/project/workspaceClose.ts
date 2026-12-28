/**
 * Complete workspace shutdown. "Close Project" and "switch to another project" both end here, so nothing of the previous project
 * (tabs, documents, search results, run/build/terminal sessions, diagnostics, git state, explorer tree …) can leak into the next one
 * or into the Welcome screen.
 *
 * Order matters: (1) tabs first - unsaved changes may cancel the whole operation, (2) stop everything that is still running,
 * (3) release the workspace itself, (4) reset every workspace-scoped store.
 */
import type { StoreApi } from 'zustand';
import { createLogger } from '@/core/log';
import { useWorkspace } from '@/state/workspace.store';

const log = createLogger('workspace.close');

type AnyStore = StoreApi<Record<string, unknown>>;

/** Puts a store back to its initial state; a numeric `version` counter is bumped (never rewound) so memoised selectors notice. */
function resetStore(store: unknown, keep: readonly string[] = []): void {
  const s = store as AnyStore & { getInitialState?: () => Record<string, unknown> };
  const cur = s.getState();
  const next: Record<string, unknown> = { ...(s.getInitialState ? s.getInitialState() : {}) };
  if (typeof cur.version === 'number') next.version = cur.version + 1;
  for (const k of keep) if (k in cur) next[k] = cur[k];
  s.setState(next, true);
}

async function step(name: string, fn: () => unknown | Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    log.warn(`close step "${name}" failed`, e);
  }
}

let closing: Promise<boolean> | null = null;

/** `true` when the workspace is closed (or none was open); `false` when the user cancelled (unsaved changes). */
export function closeWorkspaceCompletely(): Promise<boolean> {
  closing ??= run().finally(() => { closing = null; });
  return closing;
}

async function run(): Promise<boolean> {
  const { useGroups } = await import('@/features/editor/service/groupsStore');
  const { EditorService } = await import('@/features/editor/service/EditorService');

  // 1. Editor tabs (asks about unsaved changes; cancelling keeps the project exactly as it was).
  const items = Object.values(useGroups.getState().groups).flatMap((g) => g.tabs.map((t) => ({ path: t.path, groupId: g.id })));
  if (items.length > 0 && !(await EditorService.closeTabs(items))) return false;

  // 2. Everything that may still be running for the old project.
  await step('debug', async () => (await import('@/features/debug/session')).DebugSession.stop());
  await step('run', async () => (await import('@/features/run/runService')).RunService.stopAll());
  await step('terminals', async () => {
    const { terminals, useTerminals } = await import('@/features/terminal/terminalStore');
    for (const t of [...useTerminals.getState().tabs]) terminals.close(t.id);
  });
  await step('lsp', async () => {
    const { LanguageServerManager } = await import('@/features/lsp/LanguageServerManager');
    if (LanguageServerManager.running) await LanguageServerManager.stop();
  });

  // 3. The workspace itself: watchers, file index, project models, explorer session.
  useWorkspace.setState({ root: undefined, entryFile: undefined, kind: 'none', name: '' });
  await step('workspace', async () => (await import('./workspaceOpen')).onWorkspaceClosed());

  // 4. Reset every workspace-scoped store.
  await step('editor', async () => {
    const docs = await import('@/features/editor/service/documents');
    for (const d of [...docs.listDocs()]) docs.disposeDoc(d.path);
    resetStore(useGroups);
    (await import('@/features/editor/service/diffStore')).useDiffs.getState().close();
  });
  await step('navigation', async () => (await import('@/features/search/navHistory')).resetNavHistory());
  await step('find', async () => {
    (await import('@/features/search/find/findStore')).useFind.getState().clear();
    const { useUsages } = await import('@/features/search/panels/usagesStore');
    useUsages.setState({ origin: null, status: 'idle', all: [], groups: [], count: 0, version: useUsages.getState().version + 1 });
  });
  await step('diagnostics', async () => {
    (await import('@/features/lsp/stores/diagnosticsStore')).clearDiagnostics();
    const { useExtraProblems } = await import('@/features/problems/extra');
    useExtraProblems.setState({ owners: {}, version: useExtraProblems.getState().version + 1 });
    (await import('@/features/bindingErrors/store')).clearAll();
  });
  await step('build', async () => {
    const b = await import('@/features/build/buildStore');
    resetStore(b.useBuild, ['showErrors', 'showWarnings', 'showMessages']);
    b.getBuildRaw().clear();
    const p = await import('@/features/publish/store');
    resetStore(p.usePublish, ['history']);
    p.publishLog.ring.clear();
  });
  await step('runs', async () => {
    const { RunService, useRuns } = await import('@/features/run/runService');
    for (const s of [...useRuns.getState().sessions]) RunService.close(s.id);
    (await import('@/features/hotreload/service')).useHotReload.setState({ sessions: {} });
  });
  await step('git', async () => {
    (await import('@/features/git/commit/commitStore')).useCommitUi.getState().reset();
    (await import('@/features/git/log/logStore')).useLogUi.getState().resetFilter();
  });
  await step('dependencies', async () => {
    const { useDeps } = await import('@/features/dependencies/depStore');
    useDeps.setState({ results: {}, running: null, log: [], loaded: false });
  });
  await step('properties', async () => {
    const { usePropsEditor } = await import('@/features/project/properties/store');
    usePropsEditor.setState({ path: undefined, ctx: undefined, loading: false, draft: {}, search: '', page: 'application' });
  });
  await step('explorer', async () => {
    const { useExplorer } = await import('@/features/explorer/explorerStore');
    useExplorer.setState({ clipboard: null, reveal: null, editingId: null, selected: [], expanded: [] });
    (await import('@/features/explorer/tree')).explorerTree.rebuild();
  });
  await step('notifications', async () => (await import('@/state/notifications.store')).useNotifications.getState().clearHistory());

  return true;
}

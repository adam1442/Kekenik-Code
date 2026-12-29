/**
 * The one place that names the directories every scanner/watcher/indexer skips (D-01).
 * Before this, 15+ call sites carried their own list (some without `.idea`/`.vs`), so search, the watcher
 * and the file index disagreed. Rust has the matching single constant: `src-tauri/src/ignored_dirs.rs`
 * (`tests/ignoredDirsSingleSource.test.ts` keeps both in step).
 */

/** MSBuild output. */
export const BUILD_DIRS: readonly string[] = ['bin', 'obj'];
/** Version-control metadata. */
export const VCS_DIRS: readonly string[] = ['.git'];
/** IDE state (Visual Studio, JetBrains). */
export const IDE_DIRS: readonly string[] = ['.vs', '.idea'];
/** Restored third-party packages. */
export const DEPENDENCY_DIRS: readonly string[] = ['node_modules'];
/** Old-style NuGet restore folders; only some scanners skip these. */
export const NUGET_DIRS: readonly string[] = ['packages', '.nuget'];

/** Default for everything that walks a workspace: build + IDE + dependencies + VCS. */
export const IGNORED_DIRS: readonly string[] = [...BUILD_DIRS, ...IDE_DIRS, ...DEPENDENCY_DIRS, ...VCS_DIRS];

/** `IGNORED_DIRS` plus extra names, as a Set (names are compared as written; lower-case the candidate when needed). */
export function ignoredDirSet(...extra: readonly string[]): Set<string> {
  return new Set([...IGNORED_DIRS, ...extra]);
}

/** `IGNORED_DIRS` plus extra names, as a fresh array (for APIs that take `string[]`). */
export function ignoredDirList(...extra: readonly string[]): string[] {
  return [...IGNORED_DIRS, ...extra];
}

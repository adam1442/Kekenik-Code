//! The one list of directory names that search, the file watcher and the indexer skip (D-01).
//! TypeScript counterpart: `src/platform/ignoredDirs.ts` (the grouping is the same: build, IDE,
//! dependencies, VCS; `tests/ignoredDirsSingleSource.test.ts` checks that both lists agree).

/// MSBuild output.
pub const BUILD_DIRS: [&str; 2] = ["bin", "obj"];
/// Visual Studio / JetBrains state.
pub const IDE_DIRS: [&str; 2] = [".vs", ".idea"];
/// Restored third-party packages.
pub const DEPENDENCY_DIRS: [&str; 1] = ["node_modules"];
/// Version-control metadata.
pub const VCS_DIRS: [&str; 1] = [".git"];

/// Everything above, in this order.
pub const IGNORED_DIRS: [&str; 6] = [
    BUILD_DIRS[0],
    BUILD_DIRS[1],
    IDE_DIRS[0],
    IDE_DIRS[1],
    DEPENDENCY_DIRS[0],
    VCS_DIRS[0],
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_list_has_every_group_once() {
        for g in [&BUILD_DIRS[..], &IDE_DIRS[..], &DEPENDENCY_DIRS[..], &VCS_DIRS[..]] {
            for n in g {
                assert_eq!(IGNORED_DIRS.iter().filter(|x| *x == n).count(), 1, "{n}");
            }
        }
        assert_eq!(IGNORED_DIRS.len(), BUILD_DIRS.len() + IDE_DIRS.len() + DEPENDENCY_DIRS.len() + VCS_DIRS.len());
    }
}

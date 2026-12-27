namespace ProfilerHost.Core.Heap;

/// <summary>
/// A dump holds the whole memory of the app, so one that a killed host left behind must go. The host that writes a dump
/// holds `capture.lock` next to it, exclusively, for as long as the dump exists; the system releases it if the host dies.
/// </summary>
public static class DumpFiles
{
    public const string Dump = "capture.dmp.tmp";
    public const string Lock = "capture.lock";

    /// <summary>Dumps without a lock file come from hosts that did not write one; such a host may still be at it.</summary>
    public static readonly TimeSpan UnmarkedMinAge = TimeSpan.FromMinutes(15);

    public static FileStream Claim(string dir) => new(Path.Combine(dir, Lock), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);

    /// <summary>Deletes the dump and then the claim; the claim stays with a dump that could not be deleted.</summary>
    public static void Release(string dir, FileStream claim)
    {
        Delete(Path.Combine(dir, Dump));
        claim.Dispose();
        if (!File.Exists(Path.Combine(dir, Dump))) Delete(Path.Combine(dir, Lock));
    }

    /// <summary>True when a running host holds the claim of this folder.</summary>
    public static bool IsClaimed(string dir)
    {
        try
        {
            using var claim = new FileStream(Path.Combine(dir, Lock), FileMode.Open, FileAccess.ReadWrite, FileShare.None);
            return false;
        }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { return false; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return true; }
    }

    /// <summary>All workspaces, quick snapshots and those of sessions. Returns the number of dumps removed.</summary>
    public static int RemoveAbandoned(string? sessionsDir)
    {
        if (string.IsNullOrWhiteSpace(sessionsDir) || !Path.IsPathFullyQualified(sessionsDir)) return 0;
        var removed = 0;
        foreach (var workspace in Folders(sessionsDir))
            foreach (var parent in Folders(workspace).Select(d => Path.Combine(d, SnapshotStore.Folder)).Prepend(Path.Combine(workspace, SnapshotStore.Folder)))
                foreach (var dir in Folders(parent))
                    if (Remove(dir)) removed++;
        return removed;
    }

    private static bool Remove(string dir)
    {
        var dump = new FileInfo(Path.Combine(dir, Dump));
        try
        {
            if (!dump.Exists) return false;
            if (!File.Exists(Path.Combine(dir, Lock)))
            {
                if (DateTime.UtcNow - dump.LastWriteTimeUtc < UnmarkedMinAge) return false;
                dump.Delete();
                return true;
            }
            // Holding the claim while deleting: two hosts that start together do not get in each other's way.
            using (new FileStream(Path.Combine(dir, Lock), FileMode.Open, FileAccess.ReadWrite, FileShare.None)) dump.Delete();
            Delete(Path.Combine(dir, Lock));
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; /* in use: next time */ }
    }

    private static string[] Folders(string dir)
    {
        try { return Directory.Exists(dir) ? Directory.GetDirectories(dir) : []; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return []; }
    }

    private static void Delete(string path)
    {
        try { File.Delete(path); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* removed with the folder */ }
    }
}

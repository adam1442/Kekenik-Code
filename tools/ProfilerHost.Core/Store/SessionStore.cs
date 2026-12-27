using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;
using ProfilerHost.Core.Analysis.Cpu;
using ProfilerHost.Core.Protocol;

namespace ProfilerHost.Core.Store;

/// <summary>PROTOCOL.md ▸ RecordingSettings. 0 or missing = default.</summary>
public sealed record RecordingSettings(
    int DurationSeconds, int MaxDurationSeconds, int BufferMB, int MaxFileMB, int QuotaMB, string[]? Goals,
    string? Profile = null, int CounterIntervalSeconds = 1, bool NetworkEvents = false, bool GcSurvival = false)
{
    public static readonly RecordingSettings Default = new(30, 300, 64, 1024, 2048, []);

    /// <summary>Applies defaults and hard limits. `DurationSeconds` 0 stays 0: record until stop or the maximum.</summary>
    public RecordingSettings Normalize() => this with
    {
        MaxDurationSeconds = MaxDurationSeconds <= 0 ? 300 : Math.Min(MaxDurationSeconds, 3600),
        DurationSeconds = Math.Clamp(DurationSeconds, 0, 3600),
        BufferMB = BufferMB <= 0 ? 64 : Math.Clamp(BufferMB, 4, 256),
        MaxFileMB = MaxFileMB <= 0 ? 1024 : Math.Min(MaxFileMB, 4096),
        QuotaMB = QuotaMB <= 0 ? 2048 : QuotaMB,
        Goals = Goals ?? [],
        CounterIntervalSeconds = Math.Clamp(CounterIntervalSeconds, 1, 60),
    };
}

public sealed record TargetInfo(int Pid, string Name, string? CommandLine, string? ExePath, string? Arch, string? Tfm, string? RuntimeVersion, string Configuration);

/// <summary>session.json (docs/profiler/DATA_MODEL.md). `null` = unknown, never 0.</summary>
public sealed record SessionInfo
{
    public string SessionId { get; init; } = "";
    public int Schema { get; init; } = 1;
    public string CreatedUtc { get; init; } = "";
    /// <summary>When the trace started; `atMs` of snapshots counts from here. Null in sessions of older versions.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? RecordingStartedUtc { get; init; }
    /// <summary>Processors of the machine that recorded. Null in sessions of older versions.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? ProcessorCount { get; init; }
    public string Title { get; init; } = "";
    /// <summary>recording | saved | analyzed | incomplete | failed</summary>
    public string State { get; init; } = "recording";
    public string Mode { get; init; } = "attach";
    public string Profile { get; init; } = "quick";
    public TargetInfo Target { get; init; } = new(0, "", null, null, null, null, null, "unknown");
    public RecordingSettings Settings { get; init; } = RecordingSettings.Default;
    public string[] Providers { get; init; } = [];
    public long DurationMs { get; init; }
    public long FileBytes { get; init; }
    public long? SampleCount { get; init; }
    public double? SampleIntervalMsMedian { get; init; }
    public long? LostEvents { get; init; }
    public bool Partial { get; init; }
    public bool Truncated { get; init; }
    /// <summary>duration | fileSize | targetExited</summary>
    public string? LimitHit { get; init; }
    public ErrorInfo? Reason { get; init; }
    public ErrorInfo[] Warnings { get; init; } = [];
    public long? HostPeakWorkingSetBytes { get; init; }
    public string HostVersion { get; init; } = ProtocolInfo.HostVersion;
    public int ProtocolVersion { get; init; } = ProtocolInfo.Version;
    public string[] Goals { get; init; } = [];
    public string[] SnapshotIds { get; init; } = [];
    /// <summary>Never deleted for the quota. Kept as a marker file, not in session.json: a recording rewrites that.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    public bool Pinned { get; init; }
}

public sealed record SessionList(int Total, IReadOnlyList<SessionInfo> Sessions)
{
    /// <summary>Disk use of everything that counts for the quota: all workspaces, snapshots included.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public long? UsedBytes { get; init; }
}

/// <summary>One thing the quota deleted. `Kind` is session or snapshot (a quick snapshot).</summary>
public sealed record EvictedSession(string Id, string Kind, string Title, string WorkspaceKey, string CreatedUtc, long Bytes);

/// <summary>Event `sessions.evicted`.</summary>
public sealed record SessionsEvictedData(IReadOnlyList<EvictedSession> Sessions);

/// <summary>
/// `&lt;sessionsDir&gt;/&lt;workspaceKey&gt;/&lt;sessionId&gt;/{session.json, trace.nettrace}`. A recording holds `.lock` open, so
/// neither this host nor another one (CLI) deletes it.
/// </summary>
public static partial class SessionStore
{
    public const string SessionFile = "session.json";
    public const string TraceFile = "trace.nettrace";
    private const string LockFile = ".lock";
    private const string PinFile = ".pinned";
    private const string UseFile = ".used";

    /// <summary>
    /// How long the quota leaves a session or snapshot alone after a host last read it, so another IDE window does not
    /// lose what it shows. A time mark and not a held handle: it needs no cleanup after a crash.
    /// </summary>
    public static readonly TimeSpan InUseFor = TimeSpan.FromMinutes(30);

    /// <summary>Marks the folder as read just now. Best effort.</summary>
    public static void Touch(string dir)
    {
        var path = Path.Combine(dir, UseFile);
        try
        {
            if (!File.Exists(path)) File.Create(path).Dispose();
            File.SetLastWriteTimeUtc(path, DateTime.UtcNow);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* another host marks it right now */ }
    }

    private static bool InUse(string dir)
    {
        var mark = new FileInfo(Path.Combine(dir, UseFile));
        // A mark from the future (the clock was set back) must not protect forever.
        return mark.Exists && (DateTime.UtcNow - mark.LastWriteTimeUtc).Duration() < InUseFor;
    }

    public static bool IsPinned(string dir) => File.Exists(Path.Combine(dir, PinFile));

    public static SessionInfo Pin(string sessionsDir, string workspaceKey, string sessionId, bool pinned)
    {
        var dir = SessionDir(sessionsDir, workspaceKey, sessionId);
        _ = Open(sessionsDir, workspaceKey, sessionId); // fails for a missing or unreadable session
        var path = Path.Combine(dir, PinFile);
        if (pinned) File.Create(path).Dispose();
        else File.Delete(path);
        return Open(sessionsDir, workspaceKey, sessionId);
    }

    [GeneratedRegex(@"^[A-Za-z0-9_\-][A-Za-z0-9._\-]{0,127}$")]
    private static partial Regex SafeName();

    private static string Checked(string value, string what) =>
        value is not null && SafeName().IsMatch(value) ? value : throw new ProtocolException("E_BAD_REQUEST", $"Invalid {what}.");

    public static string WorkspaceDir(string sessionsDir, string workspaceKey)
    {
        if (string.IsNullOrWhiteSpace(sessionsDir) || !Path.IsPathFullyQualified(sessionsDir))
            throw new ProtocolException("E_BAD_REQUEST", "`sessionsDir` must be an absolute path.");
        return Path.Combine(sessionsDir, Checked(workspaceKey, "workspaceKey"));
    }

    public static string SessionDir(string sessionsDir, string workspaceKey, string sessionId) =>
        Path.Combine(WorkspaceDir(sessionsDir, workspaceKey), Checked(sessionId, "sessionId"));

    public static string NewSessionId() =>
        $"{DateTime.UtcNow:yyyyMMdd-HHmmss}-{Guid.NewGuid().ToString("n")[..6]}";

    public static FileStream Lock(string dir) =>
        new(Path.Combine(dir, LockFile), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose);

    public static bool IsLocked(string dir)
    {
        var path = Path.Combine(dir, LockFile);
        if (!File.Exists(path)) return false;
        try
        {
            using var _ = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
            return false; // left over from a crash
        }
        catch (FileNotFoundException) { return false; }
        catch (IOException) { return true; }
        catch (UnauthorizedAccessException) { return true; }
    }

    // Recording, snapshot and analysis write session.json from different threads.
    private static readonly object WriteLock = new();

    /// <summary>Re-reads and rewrites in one step. Null (and nothing written) when there is no readable session.</summary>
    public static SessionInfo? Update(string dir, Func<SessionInfo, SessionInfo> change)
    {
        lock (WriteLock)
        {
            if (TryRead(dir) is not { } current) return null;
            var changed = change(current);
            Write(dir, changed);
            return changed;
        }
    }

    /// <summary>Atomic: a crash leaves either the old or the new file.</summary>
    public static void Write(string dir, SessionInfo session)
    {
        lock (WriteLock) Replace(dir, session);
    }

    private static void Replace(string dir, SessionInfo session)
    {
        var temp = Path.Combine(dir, SessionFile + ".tmp");
        using (var file = new FileStream(temp, FileMode.Create, FileAccess.Write))
        {
            JsonSerializer.Serialize(file, session with { Pinned = false }, Json.Options); // the marker file decides
            file.Flush(flushToDisk: true);
        }
        File.Move(temp, Path.Combine(dir, SessionFile), overwrite: true);
    }

    private static SessionInfo? TryRead(string dir)
    {
        try
        {
            using var file = File.OpenRead(Path.Combine(dir, SessionFile));
            var session = JsonSerializer.Deserialize<SessionInfo>(file, Json.Options);
            return session is { SessionId.Length: > 0 } ? session with { Pinned = IsPinned(dir) } : null;
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }

    /// <summary>A "recording" session nobody holds is what a crashed host left behind.</summary>
    private static SessionInfo Recover(string dir, SessionInfo session)
    {
        if (session.State != "recording" || IsLocked(dir)) return session;
        var trace = new FileInfo(Path.Combine(dir, TraceFile));
        var recovered = session with { State = "incomplete", Partial = true, FileBytes = trace.Exists ? trace.Length : 0 };
        try { Write(dir, recovered); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* report it anyway */ }
        return recovered;
    }

    public static SessionInfo Open(string sessionsDir, string workspaceKey, string sessionId)
    {
        var dir = SessionDir(sessionsDir, workspaceKey, sessionId);
        if (!Directory.Exists(dir)) throw new ProtocolException("E_SESSION_NOT_FOUND", $"Session {sessionId} does not exist.");
        var session = TryRead(dir) ?? throw new ProtocolException("E_SESSION_CORRUPT", $"Session {sessionId} has no readable {SessionFile}.");
        Touch(dir);
        return Recover(dir, session);
    }

    /// <summary>Newest first. Unreadable folders are not listed.</summary>
    public static SessionList List(string sessionsDir, string workspaceKey, int offset, int limit)
    {
        var root = WorkspaceDir(sessionsDir, workspaceKey);
        if (!Directory.Exists(root)) return new(0, []) { UsedBytes = Entries(sessionsDir).Sum(e => Size(e.Dir)) };
        var all = Directory.EnumerateDirectories(root)
            .Select(d => TryRead(d) is { } s ? Recover(d, s) : null)
            .OfType<SessionInfo>()
            .OrderByDescending(s => s.CreatedUtc, StringComparer.Ordinal)
            .ToArray();
        return new(all.Length, all.Skip(Math.Max(0, offset)).Take(limit <= 0 ? 50 : Math.Min(limit, 200)).ToArray())
        {
            UsedBytes = Entries(sessionsDir).Sum(e => Size(e.Dir)),
        };
    }

    public static void Delete(string sessionsDir, string workspaceKey, string sessionId)
    {
        var dir = SessionDir(sessionsDir, workspaceKey, sessionId);
        if (!Directory.Exists(dir)) throw new ProtocolException("E_SESSION_NOT_FOUND", $"Session {sessionId} does not exist.");
        if (IsLocked(dir)) throw new ProtocolException("E_BUSY", "This session is still being recorded.");
        Directory.Delete(dir, recursive: true);
    }

    // The only files the janitor may delete: the CLI's `--out` can be any folder, with files of the user in it.
    private static readonly string[] CacheLeftovers =
        [CpuService.CacheFile + ".tmp", CpuService.CacheFile + ".etlx", CpuService.CacheFile + ".etlx.new", CpuService.EventCacheFile + ".tmp"];
    private static readonly string[] SessionLeftovers = [SessionFile + ".tmp", "markers.json.tmp", .. CacheLeftovers];

    /// <summary>
    /// Removes what a killed host left behind: half-written files and the large `.etlx` conversion. Only known names,
    /// and only in session and snapshot folders of this store. `minAge` protects a second IDE window that is writing
    /// right now. Only call while holding the heavy-work gate.
    /// </summary>
    public static int RemoveTempFiles(string sessionsDir, TimeSpan minAge)
    {
        if (!Directory.Exists(sessionsDir)) return 0;
        var removed = 0;
        var options = new EnumerationOptions { IgnoreInaccessible = true };
        IEnumerable<string> Folders(string dir) => Directory.Exists(dir) ? Directory.EnumerateDirectories(dir, "*", options).ToList() : [];

        void Clean(string dir, string[] names)
        {
            foreach (var file in names.Select(n => Path.Combine(dir, n)))
            {
                try
                {
                    if (!File.Exists(file) || DateTime.UtcNow - File.GetLastWriteTimeUtc(file) < minAge) continue;
                    File.Delete(file);
                    removed++;
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* in use: next time */ }
            }
        }

        void Snapshots(string parent)
        {
            foreach (var dir in Folders(parent))
                if (Heap.SnapshotStore.IsSnapshotFolder(dir)) Clean(dir, Heap.SnapshotStore.TempFiles);
        }

        foreach (var dir in Folders(sessionsDir).SelectMany(Folders))
        {
            if (Path.GetFileName(dir) == Heap.SnapshotStore.Folder) Snapshots(dir); // quick snapshots
            else if (File.Exists(Path.Combine(dir, SessionFile)) || File.Exists(Path.Combine(dir, SessionFile + ".tmp")))
            {
                Clean(dir, SessionLeftovers);
                Clean(Path.Combine(dir, CpuService.CacheDir), CacheLeftovers);
                Snapshots(Path.Combine(dir, Heap.SnapshotStore.Folder));
            }
        }
        return removed;
    }

    private static long Size(string dir)
    {
        try { return new DirectoryInfo(dir).EnumerateFiles("*", SearchOption.AllDirectories).Sum(f => f.Length); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return 0; }
    }

    /// <summary>The folders that count for the quota: sessions, and quick snapshots, of all workspaces.</summary>
    private static IEnumerable<(string Dir, bool Snapshot)> Entries(string sessionsDir)
    {
        if (!Directory.Exists(sessionsDir)) return [];
        var workspaces = Directory.EnumerateDirectories(sessionsDir).ToList();
        return workspaces.SelectMany(Directory.EnumerateDirectories)
            // Only folders this store created are ever deleted.
            .Where(d => File.Exists(Path.Combine(d, SessionFile)))
            .Select(d => (d, false))
            // Quick snapshots share the quota (snapshots of a session count as part of the session).
            .Concat(workspaces.Select(w => Path.Combine(w, Heap.SnapshotStore.Folder)).Where(Directory.Exists)
                .SelectMany(Directory.EnumerateDirectories).Select(d => (d, true)));
    }

    /// <summary>What the eviction report says about a folder; null = never delete it.</summary>
    private static EvictedSession? Describe(string dir, bool snapshot)
    {
        var id = Path.GetFileName(dir);
        if (snapshot)
        {
            return Heap.SnapshotStore.TryRead(dir) is { TakenUtc.Length: > 0 } info
                ? new(id, "snapshot", info.Name, Path.GetFileName(Path.GetDirectoryName(Path.GetDirectoryName(dir)!)!), info.TakenUtc, 0)
                : null;
        }
        var session = TryRead(dir);
        // A broken session.json without a trace may be a file of the user (the CLI's `--out` can be any folder).
        if (session is null && !File.Exists(Path.Combine(dir, TraceFile))) return null;
        var created = session?.CreatedUtc is { Length: > 0 } known ? known : FolderTimeUtc(dir).ToString("O");
        return new(id, "session", session?.Title ?? "", Path.GetFileName(Path.GetDirectoryName(dir)!), created, 0);
    }

    /// <summary>The earlier of the two: files written into the folder later move its write time.</summary>
    private static DateTime FolderTimeUtc(string dir)
    {
        DateTime created = Directory.GetCreationTimeUtc(dir), written = Directory.GetLastWriteTimeUtc(dir);
        return created < written ? created : written;
    }

    /// <summary>
    /// Deletes the oldest sessions of all workspaces until the total is at most `maxBytes`. Never: pinned, being
    /// recorded or analysed, read within <see cref="InUseFor"/>, or in `keep`. Returns the deleted ids and reports
    /// them once to `evicted`.
    /// </summary>
    public static IReadOnlyList<string> EnforceQuota(string sessionsDir, long maxBytes, IReadOnlySet<string>? keep = null,
        Action<SessionsEvictedData>? evicted = null)
    {
        var deleted = new List<EvictedSession>();
        var entries = Entries(sessionsDir).Select(e => (e.Dir, Bytes: Size(e.Dir), Info: Describe(e.Dir, e.Snapshot))).ToList();
        var total = entries.Sum(e => e.Bytes);
        foreach (var (dir, bytes, info) in entries.Where(e => e.Info is not null).OrderBy(e => e.Info!.CreatedUtc, StringComparer.Ordinal))
        {
            if (total <= maxBytes) break;
            if (keep?.Contains(info!.Id) == true || IsPinned(dir) || InUse(dir) || IsLocked(dir)) continue;
            try
            {
                Directory.Delete(dir, recursive: true);
                total -= bytes;
                deleted.Add(info! with { Bytes = bytes });
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* in use: try the next one */ }
        }
        if (deleted.Count > 0) evicted?.Invoke(new(deleted));
        return deleted.Select(d => d.Id).ToList();
    }
}

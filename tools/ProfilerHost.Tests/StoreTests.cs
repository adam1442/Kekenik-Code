using System.Buffers.Binary;
using System.Text;
using ProfilerHost.Core.Capture;
using ProfilerHost.Core.Heap;
using ProfilerHost.Core.Protocol;
using ProfilerHost.Core.Store;
using Xunit;

namespace ProfilerHost.Tests;

public sealed class StoreTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "kk-store-پروژه-" + Guid.NewGuid().ToString("n")[..8]);

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, true);
    }

    private string Add(string id, int day, int bytes, string state = "saved", string workspace = "ws")
    {
        var dir = SessionStore.SessionDir(_root, workspace, id);
        Directory.CreateDirectory(dir);
        File.WriteAllBytes(Path.Combine(dir, SessionStore.TraceFile), new byte[bytes]);
        SessionStore.Write(dir, new SessionInfo { SessionId = id, CreatedUtc = $"2026-01-{day:00}T00:00:00Z", State = state });
        return dir;
    }

    [Fact]
    public void Lists_newest_first_in_pages_and_deletes()
    {
        Add("a", 1, 10);
        Add("b", 2, 10);
        var list = SessionStore.List(_root, "ws", 0, 1);
        Assert.Equal((2, "b"), (list.Total, list.Sessions.Single().SessionId));
        SessionStore.Delete(_root, "ws", "b");
        Assert.Equal("a", SessionStore.List(_root, "ws", 0, 50).Sessions.Single().SessionId);
        Assert.Equal("E_SESSION_NOT_FOUND", Assert.Throws<ProtocolException>(() => SessionStore.Open(_root, "ws", "b")).Code);
    }

    [Fact]
    public void Quota_deletes_the_oldest_first_but_never_an_open_or_kept_one()
    {
        var oldest = Add("old", 1, 5000);
        Add("kept", 2, 5000, workspace: "other");
        Add("middle", 3, 5000);
        Add("new", 4, 5000);
        using (SessionStore.Lock(oldest))
        {
            var deleted = SessionStore.EnforceQuota(_root, 12_000, new HashSet<string> { "kept" });
            Assert.Equal(["middle", "new"], deleted);
            Assert.True(Directory.Exists(oldest));
            Assert.Equal("E_BUSY", Assert.Throws<ProtocolException>(() => SessionStore.Delete(_root, "ws", "old")).Code);
        }
    }

    [Fact]
    public void A_recording_left_by_a_crash_becomes_incomplete_and_a_broken_file_is_reported()
    {
        Add("crash", 1, 42, "recording");
        var s = SessionStore.Open(_root, "ws", "crash");
        Assert.Equal(("incomplete", true, 42L), (s.State, s.Partial, s.FileBytes));
        var broken = Add("broken", 2, 1);
        File.WriteAllText(Path.Combine(broken, SessionStore.SessionFile), "{ not json");
        Assert.Equal("E_SESSION_CORRUPT", Assert.Throws<ProtocolException>(() => SessionStore.Open(_root, "ws", "broken")).Code);
        Assert.Single(SessionStore.List(_root, "ws", 0, 50).Sessions);
    }

    private string QuickSnapshot(string id, int day, int bytes)
    {
        var dir = Path.Combine(SessionStore.WorkspaceDir(_root, "ws"), SnapshotStore.Folder, id);
        Directory.CreateDirectory(dir);
        File.WriteAllBytes(Path.Combine(dir, SnapshotStore.HeapFile), new byte[bytes]);
        SnapshotStore.Write(dir, new SnapshotInfo { SnapshotId = id, Name = "quick one", TakenUtc = $"2026-01-{day:00}T00:00:00Z" });
        return dir;
    }

    [Fact]
    public void Quota_goes_by_age_across_workspaces_and_snapshots_and_reports_it_once()
    {
        Add("third", 3, 5000);
        Add("first", 1, 5000, workspace: "other");
        QuickSnapshot("snap-second", 2, 5000);
        Add("newest", 4, 5000);

        var events = new List<SessionsEvictedData>();
        var deleted = SessionStore.EnforceQuota(_root, 7_000, evicted: events.Add);

        Assert.Equal(["first", "snap-second", "third"], deleted);
        var report = Assert.Single(events).Sessions;
        Assert.Equal(deleted, report.Select(r => r.Id));
        Assert.Equal(("session", "other"), (report[0].Kind, report[0].WorkspaceKey));
        Assert.Equal(("snapshot", "ws", "quick one"), (report[1].Kind, report[1].WorkspaceKey, report[1].Title));
        Assert.All(report, r => Assert.True(r.Bytes >= 5000));

        SessionStore.EnforceQuota(_root, long.MaxValue, evicted: events.Add);
        Assert.Single(events); // nothing deleted, nothing said
    }

    [Fact]
    public void Pinned_sessions_are_never_evicted_and_the_pin_survives_a_rewrite()
    {
        var dir = Add("baseline", 1, 5000);
        Add("later", 2, 5000);
        Assert.True(SessionStore.Pin(_root, "ws", "baseline", true).Pinned);
        Expire(dir);
        // A recording or analysis writes its own copy, which knows nothing of the pin.
        SessionStore.Write(dir, new SessionInfo { SessionId = "baseline", CreatedUtc = "2026-01-01T00:00:00Z", State = "analyzed" });
        Assert.True(SessionStore.List(_root, "ws", 0, 50).Sessions.Single(s => s.SessionId == "baseline").Pinned);

        Assert.Equal(["later"], SessionStore.EnforceQuota(_root, 0));

        Assert.False(SessionStore.Pin(_root, "ws", "baseline", false).Pinned);
        Expire(dir);
        Assert.Equal(["baseline"], SessionStore.EnforceQuota(_root, 0));
        Assert.Equal("E_SESSION_NOT_FOUND", Assert.Throws<ProtocolException>(() => SessionStore.Pin(_root, "ws", "gone", true)).Code);
    }

    /// <summary>Makes the last read older than the protection time.</summary>
    private static void Expire(string dir, TimeSpan? age = null) =>
        File.SetLastWriteTimeUtc(Path.Combine(dir, ".used"), DateTime.UtcNow - (age ?? SessionStore.InUseFor + TimeSpan.FromMinutes(1)));

    [Fact]
    public void A_session_read_lately_by_any_window_is_not_evicted_until_the_mark_expires()
    {
        var shown = Add("shown", 1, 5000);
        Add("idle", 2, 5000);
        _ = SessionStore.Open(_root, "ws", "shown"); // what session.open, queries and analysis go through

        Assert.Equal(["idle"], SessionStore.EnforceQuota(_root, 0));

        // No process holds anything: after a crash the mark just runs out.
        Expire(shown);
        Assert.Equal(["shown"], SessionStore.EnforceQuota(_root, 0));
    }

    [Fact]
    public void Reading_a_snapshot_protects_it_or_the_session_that_owns_it()
    {
        var quick = QuickSnapshot("snap-quick", 1, 5000);
        var owner = Add("owner", 2, 5000);
        var owned = Path.Combine(owner, SnapshotStore.Folder, "snap-owned");
        Directory.CreateDirectory(owned);
        SnapshotStore.Write(owned, new SnapshotInfo { SnapshotId = "snap-owned", SessionId = "owner", TakenUtc = "2026-01-02T00:00:00Z" });
        _ = SnapshotStore.Find(_root, "ws", null, "snap-quick");
        _ = SnapshotStore.Find(_root, "ws", "owner", "snap-owned");

        Assert.Empty(SessionStore.EnforceQuota(_root, 0));

        Expire(quick);
        Expire(owner);
        Assert.Equal(["snap-quick", "owner"], SessionStore.EnforceQuota(_root, 0));
    }

    [Fact]
    public void An_unreadable_session_json_is_dated_by_its_folder()
    {
        Add("old", 1, 5000); // January 2026, older than the folder below
        var broken = Add("broken", 2, 5000);
        File.WriteAllText(Path.Combine(broken, SessionStore.SessionFile), "{ not json");

        Assert.Equal(["old"], SessionStore.EnforceQuota(_root, 7_000)); // an empty date would have made `broken` go first
        Assert.Equal(["broken"], SessionStore.EnforceQuota(_root, 0));
    }

    [Fact]
    public void A_session_json_of_something_else_is_left_alone()
    {
        var dir = Path.Combine(_root, "project", "config");
        Directory.CreateDirectory(dir);
        File.WriteAllText(Path.Combine(dir, SessionStore.SessionFile), "{ \"user\": 1 }");

        Assert.Empty(SessionStore.EnforceQuota(_root, 0));
        Assert.True(File.Exists(Path.Combine(dir, SessionStore.SessionFile)));
    }

    [Fact]
    public void The_list_says_how_much_disk_all_workspaces_use()
    {
        Add("a", 1, 5000);
        Add("b", 2, 5000, workspace: "other");
        QuickSnapshot("snap-c", 3, 5000);
        Assert.True(SessionStore.List(_root, "ws", 0, 1).UsedBytes >= 15_000);
        Assert.True(SessionStore.List(_root, "empty", 0, 1).UsedBytes >= 15_000);
    }

    [Theory]
    [InlineData("..", "s")]
    [InlineData("ws", "../x")]
    [InlineData("ws", "")]
    [InlineData("a/b", "s")]
    public void Path_traversal_is_rejected(string workspace, string session) =>
        Assert.Equal("E_BAD_REQUEST", Assert.Throws<ProtocolException>(() => SessionStore.Delete(_root, workspace, session)).Code);
}

public class CaptureUnitTests
{
    [Fact]
    public void Allocation_events_depend_on_the_runtime_version()
    {
        ProviderSpec Runtime(int major) => CaptureProfiles.Get("memory", new CaptureOptions(major)).Providers.Single(p => p.Name == CaptureProfiles.Runtime);
        Assert.NotEqual(0, Runtime(10).Keywords & RuntimeKeywords.AllocationSampling);
        Assert.Equal(System.Diagnostics.Tracing.EventLevel.Informational, Runtime(10).Level);
        Assert.Equal(0, Runtime(8).Keywords & RuntimeKeywords.AllocationSampling);
        Assert.Equal(System.Diagnostics.Tracing.EventLevel.Verbose, Runtime(8).Level);
        foreach (var id in CaptureProfiles.Ids) Assert.Contains(CaptureProfiles.Get(id, new CaptureOptions()).Providers, p => p.Name == CaptureProfiles.Counters);
        // Nothing reads network, GC survival or wait-handle events, so no setting or runtime may turn them on.
        foreach (var id in CaptureProfiles.Ids)
            foreach (var major in new[] { 8, 9, 10 })
            {
                var providers = CaptureProfiles.Get(id, new CaptureOptions(major, NetworkEvents: true, GcSurvival: true)).Providers;
                Assert.DoesNotContain(providers, p => p.Name.StartsWith("System.Net", StringComparison.Ordinal));
                var keywords = providers.Single(p => p.Name == CaptureProfiles.Runtime).Keywords;
                Assert.Equal(0, keywords & (RuntimeKeywords.GCHeapSurvivalAndMovement | RuntimeKeywords.WaitHandle));
            }
        Assert.Throws<ProtocolException>(() => CaptureProfiles.Get("nope", new CaptureOptions()));
    }

    [Theory]
    [InlineData("quick", "freeze")]
    [InlineData("cpu", "cpu")]
    [InlineData("full", "cpu", "memory")]
    [InlineData("startup", "startup", "cpu")]
    public void Goals_choose_the_profile(string profile, params string[] goals) => Assert.Equal(profile, CaptureProfiles.FromGoals(goals));

    [Fact]
    public void Settings_get_defaults_and_hard_limits()
    {
        var s = new RecordingSettings(0, 0, 0, 0, 0, null).Normalize();
        Assert.Equal((0, 300, 64, 1024, 2048), (s.DurationSeconds, s.MaxDurationSeconds, s.BufferMB, s.MaxFileMB, s.QuotaMB));
        Assert.Equal(256, (s with { BufferMB = 4000 }).Normalize().BufferMB);
    }

    [Fact]
    public void Debug_or_release_and_the_framework_are_read_from_the_assembly()
    {
        var facts = TargetInspector.Inspect(typeof(CaptureUnitTests).Assembly.Location);
        Assert.Equal("net10.0", facts.Tfm);
#if DEBUG
        Assert.Equal("debug", facts.Configuration);
#else
        Assert.Equal("release", facts.Configuration);
#endif
        Assert.Equal("unknown", TargetInspector.Inspect("/does/not/exist.dll").Configuration);
    }

    [Fact]
    public void Old_runtimes_and_other_cpu_types_are_refused()
    {
        Assert.Equal("E_UNSUPPORTED_RUNTIME", Assert.Throws<ProtocolException>(() => TargetInspector.EnsureSupported(5, null, "x")).Code);
        var other = TargetInspector.HostArch == "x86" ? "x64" : "x86";
        Assert.Equal("E_ARCH_MISMATCH", Assert.Throws<ProtocolException>(() => TargetInspector.EnsureSupported(8, other, "x")).Code);
        TargetInspector.EnsureSupported(null, null, "unknown is not refused");
    }

    [Fact]
    public void Process_info_payload_is_parsed()
    {
        var bytes = new List<byte>();
        var pid = new byte[8];
        BinaryPrimitives.WriteInt64LittleEndian(pid, 77);
        bytes.AddRange(pid);
        bytes.AddRange(new byte[16]);
        foreach (var text in new[] { "dotnet App.dll", "Linux", "x64", "App", "10.0.1" })
        {
            bytes.AddRange(BitConverter.GetBytes(text.Length + 1));
            bytes.AddRange(Encoding.Unicode.GetBytes(text + "\0"));
        }
        Assert.Equal(new IpcProcessInfo(77, "dotnet App.dll", "Linux", "x64", "App", "10.0.1"), DiagnosticsIpc.Parse(bytes.ToArray()));
    }

    [Fact]
    public void Counters_become_a_sample_and_missing_ones_stay_null()
    {
        var s = LiveCounters.ToSample("l", 5, 2, new Dictionary<string, (double, double)>
        {
            ["working-set"] = (12, 1), ["alloc-rate"] = (2000, 2), ["gen-0-gc-count"] = (3, 2), ["cpu-usage"] = (double.NaN, 1),
        });
        Assert.Equal((12_000_000L, 1000.0, 3L), (s.WorkingSetBytes, s.AllocBytesPerSec, s.Gen0));
        Assert.Null(s.CpuPercent);
        Assert.Null(s.GcHeapBytes);
        Assert.Equal(2, s.DroppedSamples);
    }
}

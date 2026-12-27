using System.Text.Json.Nodes;
using System.Diagnostics;
using System.Text.Json;
using ProfilerHost.Core;
using ProfilerHost.Core.Capture;
using ProfilerHost.Core.Heap;
using ProfilerHost.Core.Protocol;
using ProfilerHost.Core.Store;
using Microsoft.Diagnostics.Tracing.Parsers.Clr;
using Xunit;

namespace ProfilerHost.Tests;

/// <summary>The real host, started from its OWN output folder (what ships: without the files the build removes).</summary>
internal sealed class HostProcess : IAsyncDisposable
{
    private readonly Process _process;
    private long _id;

    private HostProcess(Process process) => _process = process;

    public static HostProcess Start()
    {
        var dll = Fixtures.HostDll;
        var info = new ProcessStartInfo(LaunchedTarget.DotnetPath())
        {
            RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false,
        };
        info.ArgumentList.Add(dll);
        info.ArgumentList.Add("serve");
        var process = Process.Start(info)!;
        process.ErrorDataReceived += (_, _) => { };
        process.BeginErrorReadLine();
        return new HostProcess(process);
    }

    public long WorkingSet
    {
        get
        {
            _process.Refresh();
            return _process.WorkingSet64;
        }
    }

    public long PeakWorkingSet
    {
        get
        {
            _process.Refresh();
            return _process.PeakWorkingSet64;
        }
    }

    public async Task<JsonElement> RequestAsync(string type, object parameters)
    {
        var id = ++_id;
        await _process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { v = 1, id, type, @params = parameters }, Json.Options));
        await _process.StandardInput.FlushAsync();
        while (await _process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(120)) is { } line)
        {
            var message = JsonDocument.Parse(line).RootElement;
            if (!message.TryGetProperty("id", out var got) || got.ValueKind != JsonValueKind.Number || got.GetInt64() != id) continue;
            Assert.True(message.GetProperty("ok").GetBoolean(), line);
            return message.GetProperty("result");
        }
        throw new InvalidOperationException("The host ended.");
    }

    public async ValueTask DisposeAsync()
    {
        _process.StandardInput.Close();
        using var timeout = new CancellationTokenSource(10_000);
        try { await _process.WaitForExitAsync(timeout.Token); }
        catch (OperationCanceledException) { _process.Kill(true); }
        _process.Dispose();
    }
}

/// <summary>Known answers on a live fixture. Linux runs the dump source; Windows also runs the PSS source.</summary>
public sealed class HeapSnapshotTests(Measurements measured) : IDisposable, IClassFixture<Measurements>
{
    private readonly string _dir = Directory.CreateTempSubdirectory("kk-snap-").FullName;
    private readonly List<string> _phases = [];

    public void Dispose() => Directory.Delete(_dir, recursive: true);

    public static TheoryData<string> Sources => OperatingSystem.IsWindows() ? new() { "dump", "pss" } : new() { "dump" };

    public static TheoryData<string, string> SourcesAndRuntimes
    {
        get
        {
            var data = new TheoryData<string, string>();
            foreach (var source in OperatingSystem.IsWindows() ? new[] { "dump", "pss" } : ["dump"])
                foreach (var tfm in new[] { "net8.0", "net10.0" })
                    data.Add(source, tfm);
            return data;
        }
    }

    private SnapshotService Service(Func<string?, IHeapSource>? factory = null) => new(new HeavyWorkGate(), (name, data) =>
    {
        if (data is SnapshotProgressData p) lock (_phases) _phases.Add(p.Phase);
        return Task.CompletedTask;
    }, new HostLog()) { SourceFactory = factory };

    private SnapshotTakeParams Take(int pid, string source, bool collect = true) => new()
    {
        Pid = pid, SessionsDir = _dir, WorkspaceKey = "ws", Source = source, CollectFirst = collect, Force = true,
    };

    private HeapParams About(string id) => new() { SessionsDir = _dir, WorkspaceKey = "ws", SnapshotId = id };

    private static async Task<T> Query<T>(SnapshotService service, string type, HeapParams p) => (T)await service.QueryAsync(type, p, default);

    [SkippableTheory]
    [MemberData(nameof(SourcesAndRuntimes))]
    public async Task Counts_sizes_roots_fields_and_growth_are_exact(string source, string tfm)
    {
        Skip.IfNot(Fixtures.HasRuntime(int.Parse(tfm[3..^2])), tfm + " is not installed");
        await using var fixture = await RunningFixture.StartAsync("AllocCount", tfm, "--grow", "1000", "--hold", "120");
        await fixture.WaitForLineAsync("STEP");
        using var service = Service();
        var a = (await service.TakeAsync(Take(fixture.Process.Id, source), 1, default)).Snapshot;
        await fixture.GoAsync();
        await fixture.WaitForLineAsync("DONE ");
        var b = (await service.TakeAsync(Take(fixture.Process.Id, source), 2, default)).Snapshot;
        measured.Add($"{source} {tfm}: {a.ObjectCount} objects, {a.EdgeCount} edges, pause {a.PauseMs} ms, collect {a.CollectMs} ms, file {a.FileBytes} B");

        Assert.Equal((source, false, true), (a.Source, a.Partial, a.Collected));
        Assert.True(a.PauseMs > 0);
        Assert.Contains("collect", _phases);
        Assert.Contains("references", _phases);
        var types = await Query<HeapTypesResult>(service, "heap.types", About(a.SnapshotId) with { Limit = 500 });
        var items = types.Rows.Single(r => r.Type == "LeakItem");
        // 64-bit: header 8 + method table 8 + reference 8 + int (padded) 8 = 32 bytes, no tolerance.
        Assert.Equal((10_000L, 320_000L, true), (items.Count, items.Bytes, items.IsUserType));
        // byte[64] = header 8 + method table 8 + length 8 + 64 = 88 bytes; the framework has a few byte[] of its own.
        var bytes = types.Rows.Single(r => r.Type == "System.Byte[]");
        Assert.True(bytes.Count >= 10_000 && bytes.Bytes >= 880_000 && bytes.Bytes < 880_000 + 512 * 1024, $"{bytes.Count} byte[], {bytes.Bytes} B");
        var text = types.Rows.Single(r => r.Type == "System.String");
        // 1 000 strings of 100 chars = 222 bytes each, plus the runtime's own strings.
        Assert.True(text.Count >= 1_000 && text.Bytes >= 222_000, $"{text.Count} strings, {text.Bytes} B");

        var instance = (await Query<HeapInstancesResult>(service, "heap.instances", About(a.SnapshotId) with { TypeId = items.TypeId, Offset = 5, Limit = 1 }));
        Assert.Equal(10_000, instance.Total);
        var item = await Query<HeapObjectResult>(service, "heap.object", About(a.SnapshotId) with { Address = instance.Rows[0].Address });
        var payload = item.Fields.Single(f => f.Type == "System.Byte[]");
        Assert.Equal(64, (await Query<HeapObjectResult>(service, "heap.object", About(a.SnapshotId) with { Address = payload.Address })).Length);
        Assert.Contains(item.Fields, f => int.TryParse(f.Value, out var id) && id is >= 0 and < 10_000);
        Assert.StartsWith("<Id>k__BackingField=", instance.Rows[0].Preview);

        var list = types.Rows.Single(r => r.Type.StartsWith("System.Collections.Generic.List<", StringComparison.Ordinal) && r.Type.Contains("LeakItem"));
        var listRow = (await Query<HeapInstancesResult>(service, "heap.instances", About(a.SnapshotId) with { TypeId = list.TypeId })).Rows.Single();
        var owner = await Query<HeapObjectResult>(service, "heap.object", About(a.SnapshotId) with { Address = listRow.Address });
        Assert.Contains(owner.Roots, r => r.Kind == "static" && r.Description == "Keep.Items");
        // Held only by a [ThreadStatic] field: alive, not garbage.
        Assert.Equal(1, types.Rows.Single(r => r.Type == "ThreadHeld").Count);

        var diff = await Query<HeapDiffResult>(service, "heap.diff", About("") with { A = a.SnapshotId, B = b.SnapshotId, MyCodeOnly = true, UserModules = ["AllocCount"] });
        var grown = diff.Rows.Single(r => r.Type == "LeakItem");
        Assert.Equal((10_000L, 11_000L, 1_000L, 32_000L), (grown.CountA, grown.CountB, grown.DeltaCount, grown.DeltaBytes));
        Assert.Equal(2, SnapshotService.List(About("")).Snapshots.Count);
        Assert.Empty(Directory.EnumerateFiles(_dir, "*.tmp", SearchOption.AllDirectories)); // the dump is gone
        await service.DeleteAsync(About(a.SnapshotId), default);
        Assert.Single(SnapshotService.List(About("")).Snapshots);
    }

    [Theory]
    [MemberData(nameof(Sources))]
    public async Task Unreachable_objects_are_flagged_and_vanish_after_collecting(string source)
    {
        await using var fixture = await RunningFixture.StartAsync("AllocCount", "net10.0", "--garbage", "1000", "--hold", "120");
        await fixture.WaitForLineAsync("DONE ");
        using var service = Service();
        async Task<(long Alive, long All, SnapshotInfo Info)> Dead(bool collect)
        {
            var s = (await service.TakeAsync(Take(fixture.Process.Id, source, collect), 1, default)).Snapshot;
            async Task<long> Count(bool garbage) => (await Query<HeapTypesResult>(service, "heap.types",
                About(s.SnapshotId) with { Filter = "DeadItem", IncludeGarbage = garbage })).Rows.SingleOrDefault()?.Count ?? 0;
            return (await Count(false), await Count(true), s);
        }

        var before = await Dead(collect: false);
        Assert.Equal((0L, 1000L), (before.Alive, before.All));
        Assert.True(before.Info.GarbageObjects >= 1000);
        var after = await Dead(collect: true);
        Assert.Equal((0L, 0L), (after.Alive, after.All));
    }

    /// <summary>≈ 500 k objects through the shipped host: its peak memory is measured and recorded.</summary>
    [Fact]
    public async Task Half_a_million_objects_through_the_real_host()
    {
        await using var fixture = await RunningFixture.StartAsync("AllocCount", "net10.0", "--bulk", "485000", "--hold", "120");
        await fixture.WaitForLineAsync("DONE ");
        await using var host = HostProcess.Start();
        var clock = Stopwatch.StartNew();
        var taken = await host.RequestAsync("snapshot.take", new { pid = fixture.Process.Id, sessionsDir = _dir, workspaceKey = "ws", force = true });
        var ms = clock.ElapsedMilliseconds;
        var snapshot = taken.GetProperty("snapshot");
        await host.RequestAsync("heap.summary", new { sessionsDir = _dir, workspaceKey = "ws", snapshotId = snapshot.GetProperty("snapshotId").GetString() });
        var peak = host.PeakWorkingSet;
        measured.Add($"{snapshot.GetProperty("objectCount")} objects, {snapshot.GetProperty("source")}: {ms} ms total, "
            + $"pause {snapshot.GetProperty("pauseMs")} ms, collect {snapshot.GetProperty("collectMs")} ms, "
            + $"file {snapshot.GetProperty("fileBytes").GetInt64() >> 10} KB, host peak {peak >> 20} MB");
        Assert.True(snapshot.GetProperty("objectCount").GetInt64() > 500_000);
        Assert.True(peak < 450L << 20, $"host peak {peak >> 20} MB");
    }

    /// <summary>The classic leak (console, and real WPF windows on Windows): every leaked object and the field holding them.</summary>
    [SkippableTheory]
    [InlineData("StaticEventLeak", "net10.0", "Subscriber", 500, "Publisher.Changed")]
    [InlineData("StaticEventLeakWpf", "net10.0-windows", "LeakyWindow", 20, "Theme.Changed")]
    public async Task Static_event_leaks_are_counted_and_their_root_is_named(string name, string tfm, string type, int leaked, string root)
    {
        Skip.If(tfm.EndsWith("-windows", StringComparison.Ordinal) && !OperatingSystem.IsWindows(), "WPF needs Windows");
        await using var fixture = await RunningFixture.StartAsync(name, tfm, "--hold", "120");
        await fixture.WaitForLineAsync("DONE ");
        foreach (var source in OperatingSystem.IsWindows() ? new[] { "dump", "pss" } : ["dump"])
        {
            using var service = Service();
            var s = (await service.TakeAsync(Take(fixture.Process.Id, source), 1, default)).Snapshot;
            var row = (await Query<HeapTypesResult>(service, "heap.types", About(s.SnapshotId) with { Filter = type, Limit = 100 }))
                .Rows.Single(r => r.Type == type);
            Assert.Equal(leaked, row.Count);

            // static field → delegate; the delegate's invocation list holds every subscriber.
            var delegates = (await Query<HeapTypesResult>(service, "heap.types", About(s.SnapshotId) with { Filter = "System.EventHandler", Limit = 100 }))
                .Rows.Single(r => r.Type == "System.EventHandler");
            var rooted = false;
            for (var offset = 0; offset < delegates.Count && !rooted; offset += 500)
                foreach (var d in (await Query<HeapInstancesResult>(service, "heap.instances", About(s.SnapshotId) with { TypeId = delegates.TypeId, Offset = offset, Limit = 500 })).Rows)
                {
                    var o = await Query<HeapObjectResult>(service, "heap.object", About(s.SnapshotId) with { Address = d.Address });
                    if (rooted = o.Roots.Any(r => r.Kind == "static" && r.Description == root)) break;
                }
            Assert.True(rooted, $"{source}: no static root {root}");
            measured.Add($"{source} {name}: {leaked} {type}, root {root}, pause {s.PauseMs} ms");
        }
    }

    private sealed class Fake : IHeapSource
    {
        public string Kind => "dump";
        public Task<IHeapCapture> CaptureAsync(int pid, string workDir, CancellationToken ct) => Task.FromResult<IHeapCapture>(SyntheticCapture.Small());
    }

    [Fact]
    public async Task A_snapshot_of_a_session_is_linked_from_it()
    {
        await using var fixture = await RunningFixture.StartAsync("AllocCount", "net10.0", "--hold", "60");
        var sessionDir = SessionStore.SessionDir(_dir, "ws", "s1");
        Directory.CreateDirectory(sessionDir);
        SessionStore.Write(sessionDir, new SessionInfo { SessionId = "s1", State = "saved", CreatedUtc = DateTime.UtcNow.AddSeconds(-5).ToString("O") });
        using var service = Service(_ => new Fake());

        var snapshot = (await service.TakeAsync(Take(fixture.Process.Id, "dump", false) with { SessionId = "s1", Name = "  Before  " }, 1, default)).Snapshot;

        Assert.Equal(("s1", "Before"), (snapshot.SessionId, snapshot.Name));
        Assert.InRange(snapshot.AtMs!.Value, 5_000, 60_000);
        Assert.Equal([snapshot.SnapshotId], SessionStore.Open(_dir, "ws", "s1").SnapshotIds);
        Assert.Contains("\"snapshot\"", File.ReadAllText(Path.Combine(sessionDir, "markers.json")));
        Assert.Equal("After", service.Rename(About(snapshot.SnapshotId) with { Name = "After" }).Snapshot.Name);
        await service.DeleteAsync(About(snapshot.SnapshotId), default);
        Assert.Empty(SessionStore.Open(_dir, "ws", "s1").SnapshotIds);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)] // markers.json written before markers carried the snapshot id
    public async Task Rename_and_delete_follow_the_marker_of_the_snapshot(bool old)
    {
        var sessionDir = SessionStore.SessionDir(_dir, "ws", "s1");
        Directory.CreateDirectory(sessionDir);
        SnapshotInfo Put(string id, string name, long atMs)
        {
            var dir = Path.Combine(sessionDir, SnapshotStore.Folder, id);
            Directory.CreateDirectory(dir);
            var info = new SnapshotInfo { SnapshotId = id, SessionId = "s1", Name = name, AtMs = atMs, TakenUtc = id };
            SnapshotStore.Write(dir, info);
            return info;
        }
        Put("snap-a", "A", 100);
        Put("snap-b", "B", 200);
        SessionStore.Write(sessionDir, new SessionInfo { SessionId = "s1", State = "saved", SnapshotIds = ["snap-a", "snap-b"] });
        var path = Path.Combine(sessionDir, "markers.json");
        string Marker(string id, string label, int at) =>
            $$"""{"kind":"snapshot","startMs":{{at}},"durationMs":0,"count":1,"label":"{{label}}"{{(old ? "" : $",\"snapshotId\":\"{id}\"")}}}""";
        File.WriteAllText(path, $$"""[{"kind":"bookmark","startMs":100,"durationMs":0,"count":1,"label":"A"},{{Marker("snap-a", "A", 100)}},{{Marker("snap-b", "B", 200)}}]""");
        using var service = Service();
        (string?, string?)[] Read() => JsonNode.Parse(File.ReadAllText(path))!.AsArray().Select(m => ((string?)m!["kind"], (string?)m["label"])).ToArray();

        service.Rename(About("snap-a") with { Name = "Renamed" });
        Assert.Equal([("bookmark", "A"), ("snapshot", "Renamed"), ("snapshot", "B")], Read());

        await service.DeleteAsync(About("snap-a"), default);
        Assert.Equal([("bookmark", "A"), ("snapshot", "B")], Read());
    }

    [Fact]
    public async Task A_snapshot_nobody_asks_about_is_released_and_loads_again()
    {
        var dir = Path.Combine(SnapshotStore.Parent(_dir, "ws", null), "snap-idle");
        Directory.CreateDirectory(dir);
        SnapshotBuilder.Build(SyntheticCapture.Small(), Path.Combine(dir, SnapshotStore.HeapFile), new BuildOptions(), null, default);
        SnapshotStore.Write(dir, new SnapshotInfo { SnapshotId = "snap-idle" });
        using var service = new SnapshotService(new HeavyWorkGate(), (_, _) => Task.CompletedTask, new HostLog()) { ViewIdleLimit = TimeSpan.FromMilliseconds(200) };

        await service.QueryAsync("heap.types", About("snap-idle"), default);
        Assert.Equal(1, service.LoadedViews);
        for (var i = 0; i < 200 && service.LoadedViews > 0; i++) await Task.Delay(50);
        Assert.Equal(0, service.LoadedViews);
        await service.QueryAsync("heap.types", About("snap-idle"), default);
        Assert.Equal(1, service.LoadedViews);
    }

    [Fact]
    public void Value_heads_read_in_blocks_match_single_reads()
    {
        var path = Path.Combine(_dir, "values.kheap");
        const int count = 3000;
        var offsets = new uint[count + 1];
        using (var writer = new KHeapWriter(path))
        {
            writer.Begin(KSection.Values);
            uint at = 0;
            for (var i = 0; i < count; i++)
            {
                var record = new byte[ValueRecord.HeaderBytes + i % 90]; // some shorter than a hash, 140 KB in all
                BitConverter.TryWriteBytes(record.AsSpan(0), (uint)i);
                BitConverter.TryWriteBytes(record.AsSpan(4), (ushort)(i % 90));
                if (i % 90 >= 8) BitConverter.TryWriteBytes(record.AsSpan(ValueRecord.HeaderBytes), (ulong)i * 31);
                writer.Append(record);
                offsets[i] = at;
                at += (uint)record.Length;
            }
            writer.End();
            writer.Complete(KFileFlags.None, 0, 0, 0, 0);
        }
        offsets[count] = KHeapFormat.NoValue;
        using var reader = KHeapReader.Open(path);
        var cursor = reader.ValueHeads();

        foreach (var offset in offsets.Concat(offsets.Reverse()))
        {
            var single = reader.Value(offset);
            Assert.Equal(single is not null, cursor.TryRead(offset, out var length, out var hash));
            Assert.Equal((single?.Length ?? 0, single?.Hash ?? 0), (length, hash));
        }
    }

    [Fact]
    public void Abandoned_dumps_are_removed_but_not_the_one_a_running_host_writes()
    {
        var workspace = SessionStore.WorkspaceDir(_dir, "ws");
        string Snapshot(string parent, string id, bool claimFile, TimeSpan age)
        {
            var dir = Path.Combine(parent, SnapshotStore.Folder, id);
            Directory.CreateDirectory(dir);
            var dump = Path.Combine(dir, DumpFiles.Dump);
            File.WriteAllText(dump, "memory");
            File.SetLastWriteTimeUtc(dump, DateTime.UtcNow - age);
            if (claimFile) File.WriteAllText(Path.Combine(dir, DumpFiles.Lock), "");
            return dir;
        }
        var killed = Snapshot(workspace, "snap-killed", true, TimeSpan.Zero);
        var inSession = Snapshot(Path.Combine(_dir, "other", "s1"), "snap-session", true, TimeSpan.Zero);
        var running = Snapshot(workspace, "snap-running", false, TimeSpan.FromHours(1));
        var young = Snapshot(workspace, "snap-young", false, TimeSpan.Zero);
        var old = Snapshot(workspace, "snap-old", false, TimeSpan.FromHours(1));
        using (DumpFiles.Claim(running))
        {
            Assert.Equal(3, DumpFiles.RemoveAbandoned(_dir));
            Assert.Equal([false, false, true, false], new[] { killed, inSession, young, old }.Select(d => File.Exists(Path.Combine(d, DumpFiles.Dump))));
            SnapshotStore.RemoveLeftovers(_dir, "ws", TimeSpan.Zero);
            Assert.True(File.Exists(Path.Combine(running, DumpFiles.Dump)));
        }

        Assert.Equal(1, DumpFiles.RemoveAbandoned(_dir)); // its host is gone now
        Assert.False(File.Exists(Path.Combine(running, DumpFiles.Dump)));
    }

    [Fact]
    public void Only_an_induced_gen2_collection_counts_as_the_forced_one()
    {
        var c = new InducedCollection();
        c.Suspending(10);
        c.Started(1, 2, GCReason.AllocLarge, GCType.BackgroundGC);
        Assert.Null(c.Stopped(1, 11));
        Assert.Null(c.Fallback); // a background collection never stands in

        c.Suspending(20);
        c.Started(2, 2, GCReason.AllocSmall, GCType.NonConcurrentGC);
        Assert.Null(c.Stopped(2, 25));
        Assert.Equal(5, c.Fallback!.Ms);

        c.Suspending(30);
        c.Started(3, 2, GCReason.Induced, GCType.NonConcurrentGC);
        c.Started(4, 0, GCReason.AllocSmall, GCType.ForegroundGC);
        Assert.Null(c.Stopped(4, 31));
        Assert.Equal(12, c.Stopped(3, 42)!.Ms);
    }

    [Fact]
    public async Task The_forced_collection_of_a_real_app_is_reported_as_induced()
    {
        await using var fixture = await RunningFixture.StartAsync("AllocCount", "net10.0", "--hold", "60");
        var clock = System.Diagnostics.Stopwatch.StartNew();

        // With another reason it would only be accepted when this long timeout ran out.
        var (collected, _) = await GcCollector.CollectAsync(fixture.Process.Id, default, timeoutMs: 60_000);

        Assert.True(collected);
        Assert.InRange(clock.Elapsed.TotalSeconds, 0, 40);
    }

    private sealed class Broken(Func<CancellationToken, Task> act) : IHeapSource
    {
        public string Kind => "dump";

        public async Task<IHeapCapture> CaptureAsync(int pid, string workDir, CancellationToken ct)
        {
            await act(ct);
            throw new IOException("gone");
        }
    }

    [Fact]
    public async Task Exit_cancel_and_missing_target_leave_nothing_behind()
    {
        await using var fixture = await RunningFixture.StartAsync("AllocCount", "net10.0", "--hold", "60");
        using var exits = Service(_ => new Broken(_ =>
        {
            fixture.Process.Kill();
            return Task.CompletedTask;
        }));
        using var cancel = new CancellationTokenSource();
        using var cancels = Service(_ => new Broken(async ct =>
        {
            await cancel.CancelAsync();
            ct.ThrowIfCancellationRequested();
        }));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => cancels.TakeAsync(Take(fixture.Process.Id, "dump", false), 1, cancel.Token));
        var error = await Assert.ThrowsAsync<ProtocolException>(() => exits.TakeAsync(Take(fixture.Process.Id, "dump", false), 2, default));
        Assert.Equal("E_TARGET_EXITED", error.Code);
        error = await Assert.ThrowsAsync<ProtocolException>(() => exits.TakeAsync(Take(fixture.Process.Id, "dump", false), 3, default));
        Assert.Equal("E_TARGET_NOT_FOUND", error.Code);
        Assert.Empty(SnapshotService.List(About("")).Snapshots);
        Assert.Empty(Directory.EnumerateFiles(_dir, "*", SearchOption.AllDirectories));
    }
}

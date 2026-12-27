using System.Text.Json;
using System.Text.Json.Nodes;
using ProfilerHost.Core;
using ProfilerHost.Core.Analysis.Cpu;
using ProfilerHost.Core.Analysis.Events;
using ProfilerHost.Core.Analysis.Symbols;
using ProfilerHost.Core.Capture;
using ProfilerHost.Core.Insights;
using ProfilerHost.Core.Protocol;
using ProfilerHost.Core.Store;
using Xunit;

namespace ProfilerHost.Tests;

/// <summary>
/// Every runtime view over one hand-made recording, and the golden files the TypeScript tests read too.
/// Regenerate them with `KK_WRITE_GOLDEN=1 dotnet test --filter RuntimeViewTests`.
/// </summary>
public sealed class RuntimeViewTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("kk-views-").FullName;
    private readonly SymbolResolver _symbols = new();

    public void Dispose()
    {
        _symbols.Dispose();
        Directory.Delete(_dir, true);
    }

    private RuntimeViews Build()
    {
        var cpu = new CpuCacheBuilder();
        StackRef Stack(params string[] leafFirst) => cpu.Stack(leafFirst.Select(n => cpu.Method(new(n, n.StartsWith("App.", StringComparison.Ordinal) ? "App" : "System.Private.CoreLib"))).ToList());
        const string Pump = "System.Windows.Threading.Dispatcher.PushFrameImpl()";
        var idle = Stack("MS.Win32.UnsafeNativeMethods.GetMessageW()", Pump);
        var sleep = Stack("System.Threading.Thread.Sleep(int32)", "App.Handlers.OnClick()", Pump);
        var thrown = Stack("App.Parser.Parse()", "App.Worker.Loop()");
        for (var t = 0; t < 3000; t += 10)
        {
            var busy = t is >= 500 and < 1300;
            cpu.Add(1, t, true, busy ? sleep : idle);
            cpu.Add(2, t, false, thrown);
        }

        var events = new EventsBuilder();
        void Send(int id, double t, EventStack stack, params (string Name, object Value)[] fields)
        {
            var map = fields.ToDictionary(f => f.Name, f => f.Value);
            events.Runtime(id, t, 2, n => map.GetValueOrDefault(n), stack);
        }
        var none = EventStack.None;
        var at = new EventStack(thrown.Node, -1);
        Send(ClrEventIds.SuspendEeBegin, 100, none, ("Reason", 1));
        Send(ClrEventIds.GcStart, 101, none, ("Count", 1), ("Depth", 2), ("Reason", 1), ("Type", 0));
        events.HeapHistory([new(0, 500, 100, 10), new(3, 900, 900, 0)]);
        Send(ClrEventIds.GcEnd, 103, none, ("Count", 1));
        Send(ClrEventIds.GcHeapStats, 103, none, ("GenerationSize0", 100), ("GenerationSize3", 900), ("TotalPromotedSize0", 50));
        Send(ClrEventIds.RestartEeEnd, 108, none);
        Send(ClrEventIds.AllocationTick, 200, at, ("AllocationAmount64", 102_400), ("ObjectSize", 100_000), ("AllocationKind", 1), ("TypeName", "System.Byte[]"));
        Send(ClrEventIds.ExceptionThrown, 300, at, ("ExceptionType", "System.FormatException"), ("ExceptionMessage", "bad"));
        Send(ClrEventIds.ContentionStart, 400, at, ("LockOwnerThreadID", 1));
        Send(ClrEventIds.ContentionStop, 450, none, ("DurationNs", 50_000_000.0));
        Send(ClrEventIds.PoolAdjustment, 600, none, ("NewWorkerThreadCount", 12), ("Reason", 6));
        Send(ClrEventIds.PoolThreadStart, 610, none, ("ActiveWorkerThreadCount", 4));
        events.Module(7, "C:\\app\\App.dll");
        events.JitStarted(5, 1, 42);
        events.MethodLoaded(9, 1, 42, true, "App.Program", "Main", 7);
        events.AssemblyLoadStarted(2, "App");
        events.AssemblyLoadStopped(4, "App");
        foreach (var t in new[] { 1000.0, 2000.0 })
            events.Counter(t, new Dictionary<string, object> { ["Name"] = "working-set", ["DisplayName"] = "Working Set", ["DisplayUnits"] = "MB", ["Mean"] = t / 100, ["IntervalSec"] = 1.0 });

        var path = Path.Combine(_dir, "cpu.kca");
        cpu.Write(path, 3000, 0, 1, 1);
        var eventPath = Path.Combine(_dir, "events.kev");
        events.Build(1).Write(eventPath);
        File.WriteAllText(Path.Combine(_dir, "markers.json"), """[{"kind":"bookmark","startMs":1500,"durationMs":0,"count":1,"label":"before click"},{"kind":"evil","startMs":1,"durationMs":0,"count":1,"label":"x"}]""");
        var data = CpuData.TryLoad(path)!;
        return new RuntimeViews(new CpuViews(data, _symbols), EventCache.TryLoad(eventPath)!, _symbols, _dir, processorCount: 4);
    }

    private static readonly (string View, Type? Row, Type? Info, string? Filter)[] All =
    [
        ("gc.events", typeof(GcRecord), typeof(GcInfo), null),
        ("alloc.types", typeof(AllocTypeRow), typeof(AllocInfo), null),
        ("alloc.callsites", typeof(AllocSiteRow), typeof(AllocInfo), null),
        ("alloc.large", typeof(LargeAllocRow), typeof(AllocInfo), null),
        ("exceptions.group", typeof(ExceptionGroupRow), typeof(ExceptionInfo), null),
        ("exceptions.list", typeof(ExceptionRow), typeof(ExceptionInfo), null),
        ("locks.list", typeof(LockRow), typeof(LockInfo), null),
        ("threads.list", typeof(ThreadListRow), typeof(PoolInfo), null),
        ("startup.summary", typeof(JitRow), typeof(StartupInfo), null),
        ("counters.list", typeof(CounterRow), null, null),
        ("counters.series", null, null, "working-set"),
        ("ui.freezes", typeof(FreezeRow), typeof(FreezeInfo), null),
        ("timeline.series", null, null, null),
        ("timeline.markers", typeof(MarkerRow), null, null),
    ];

    private static string Golden(string view) => Path.Combine(Fixtures.Tools, "ProfilerHost.Tests", "golden", $"runtime-view.{view}.json");

    [Fact]
    public void Every_view_matches_its_golden_file()
    {
        var views = Build();
        foreach (var (view, row, info, filter) in All)
        {
            var result = views.Query(new() { View = view, Filter = filter, Points = 6 }, default);
            var node = JsonSerializer.SerializeToNode(result, Json.Options)!;
            if (Environment.GetEnvironmentVariable("KK_WRITE_GOLDEN") == "1")
                File.WriteAllText(Golden(view), node.ToJsonString(new JsonSerializerOptions(Json.Options) { WriteIndented = true }) + "\n");
            var golden = JsonNode.Parse(File.ReadAllText(Golden(view)))!;
            Assert.True(JsonNode.DeepEquals(golden, node), $"{view}: {node.ToJsonString()}");
            if (row is not null) SameShape(golden["rows"]![0]!, row);
            if (info is not null) SameShape(golden["info"]!, info);
        }
    }

    private static void SameShape(JsonNode node, Type type) =>
        Assert.True(JsonNode.DeepEquals(node, JsonSerializer.SerializeToNode(node.Deserialize(type, Json.Options), type, Json.Options)), type.Name);

    [Fact]
    public void Sampled_lock_waits_of_any_thread_are_listed_filtered_and_sorted_with_measured_ones()
    {
        var cpu = new CpuCacheBuilder();
        StackRef Stack(params string[] leafFirst) => cpu.Stack(leafFirst.Select(n => cpu.Method(new(n, n.StartsWith("App.", StringComparison.Ordinal) ? "App" : "System.Private.CoreLib"))).ToList());
        var semaphore = Stack("System.Threading.SemaphoreSlim.Wait()", "App.Queue.Take()");
        var mutex = Stack("System.Threading.WaitHandle.WaitOne()", "System.Threading.Mutex.WaitOne()", "App.Files.Save()");
        var parked = Stack("System.Threading.LowLevelLifoSemaphore.WaitForSignal()", "System.Threading.PortableThreadPool+WorkerThread.WorkerThreadStart()");
        var monitor = Stack("System.Threading.Monitor.Enter(class System.Object)", "App.Cache.Get()");
        var logger = Stack("System.Threading.SemaphoreSlim.Wait()", "System.Collections.Concurrent.BlockingCollection`1[System.__Canon].Take()");
        for (var t = 0; t < 1000; t += 10)
        {
            if (t < 500) cpu.Add(5, t, true, semaphore); // no window thread: a console app or a server
            if (t < 200) cpu.Add(6, t, true, mutex);
            cpu.Add(7, t, true, parked);
            cpu.Add(9, t, true, logger);
            if (t < 300) cpu.Add(8, t, true, monitor);
        }
        var events = new EventsBuilder();
        events.Runtime(ClrEventIds.ContentionStart, 0, 8, _ => null, new EventStack(monitor.Node, -1));
        events.Runtime(ClrEventIds.ContentionStop, 300, 8, n => n == "DurationNs" ? 300_000_000.0 : null, EventStack.None);
        var path = Path.Combine(_dir, "cpu.kca");
        cpu.Write(path, 1000, 0, 1, 1);
        var eventPath = Path.Combine(_dir, "events.kev");
        events.Build(1).Write(eventPath);
        var views = new RuntimeViews(new CpuViews(CpuData.TryLoad(path)!, _symbols), EventCache.TryLoad(eventPath)!, _symbols, _dir);
        LockRow[] Rows(string? filter) => views.Query(new() { View = "locks.list", Filter = filter }, default).Rows.Cast<LockRow>().ToArray();

        var rows = Rows(null);
        Assert.Equal([("Queue.Take", true), ("Cache.Get", false), ("Files.Save", true)], rows.Select(r => (r.Method!.Name, r.Estimated)));
        Assert.Equal((500.0, 300.0, 200.0), (rows[0].TotalWaitMs, rows[1].TotalWaitMs, rows[2].TotalWaitMs));
        Assert.Equal([1, 2, 3], rows.Select(r => r.Id));
        Assert.Equal("Files.Save", Assert.Single(Rows("files")).Method!.Name);
    }

    [Fact]
    public void Large_allocation_totals_cover_more_than_one_page()
    {
        var cpu = new CpuCacheBuilder();
        var events = new EventsBuilder();
        for (var i = 0; i < 700; i++)
        {
            var map = new Dictionary<string, object> { ["AllocationAmount64"] = 102_400, ["ObjectSize"] = 100_000, ["AllocationKind"] = 1, ["TypeName"] = "System.Byte[]" };
            events.Runtime(ClrEventIds.AllocationTick, i, 2, n => map.GetValueOrDefault(n), EventStack.None);
        }
        var path = Path.Combine(_dir, "cpu.kca");
        cpu.Write(path, 1000, 0, 1, 1);
        var views = new RuntimeViews(new CpuViews(CpuData.TryLoad(path)!, _symbols), events.Build(1), _symbols, _dir);

        var input = InsightInputBuilder.Build(views, new SessionInfo { Profile = "memory", DurationMs = 1000 },
            new InsightsParams { SessionId = "s", SessionsDir = _dir, WorkspaceKey = "ws" }, default);

        Assert.Equal((700L, 70_000_000L), (input.LargeAllocs.Count, input.LargeAllocs.Bytes));
    }

    [Theory]
    [InlineData("quick", false)]
    [InlineData("memory", false)]
    [InlineData("startup", false)]
    [InlineData("cpu", true)]
    [InlineData("full", true)]
    public void Starvation_is_not_measured_without_the_threading_keyword(string profile, bool measured)
    {
        var events = new EventsBuilder();
        var cpu = new CpuCacheBuilder();
        var path = Path.Combine(_dir, "cpu.kca");
        cpu.Write(path, 1000, 0, 1, 1);
        var providers = CaptureProfiles.Get(profile, new CaptureOptions()).Providers.Select(p => p.ToConfigString()).ToArray();
        // With the provider list, and as a session that has none.
        foreach (var list in new[] { providers, [] })
        {
            var views = new RuntimeViews(new CpuViews(CpuData.TryLoad(path)!, _symbols), events.Build(1), _symbols, _dir,
                session: new SessionInfo { Profile = profile, Providers = list });
            var starvation = views.FindStarvation();
            Assert.Equal((measured, false), (starvation.Measured, starvation.Suspected));
            Assert.Equal(measured, starvation.Reason.StartsWith("No sign", StringComparison.Ordinal));
        }
    }

    [Fact]
    public void Starvation_uses_the_processor_count_of_the_recording_machine()
    {
        var events = new EventsBuilder();
        events.Runtime(ClrEventIds.PoolAdjustment, 100, 1, n => n == "NewWorkerThreadCount" ? 10 : n == "Reason" ? 8 : null, EventStack.None);
        var path = Path.Combine(_dir, "cpu.kca");
        new CpuCacheBuilder().Write(path, 1000, 0, 1, 1);
        bool Suspected(int cores) => new RuntimeViews(new CpuViews(CpuData.TryLoad(path)!, _symbols), events.Build(1), _symbols, _dir,
            session: new SessionInfo { Profile = "cpu", ProcessorCount = cores }).FindStarvation().Suspected;
        Assert.True(Suspected(4));
        Assert.False(Suspected(64));
    }

    [Fact]
    public void An_event_cache_of_an_older_version_is_not_loaded()
    {
        var path = Path.Combine(_dir, "events.kev");
        new EventsBuilder().Build(1).Write(path);
        Assert.NotNull(EventCache.TryLoad(path));
        var bytes = File.ReadAllBytes(path);
        BitConverter.GetBytes(1).CopyTo(bytes, 4); // magic, then version
        File.WriteAllBytes(path, bytes);
        Assert.Null(EventCache.TryLoad(path));
    }

    [Fact]
    public void Views_give_exact_answers_for_the_hand_made_recording()
    {
        var views = Build();
        QueryResult Q(string view, QueryParams? q = null) => views.Query((q ?? new()) with { View = view }, default);

        var freeze = (FreezeRow)Assert.Single(Q("ui.freezes").Rows);
        Assert.Equal(("sleep", "hang", 800.0, "Handlers.OnClick"), (freeze.Kind, freeze.Severity, freeze.DurationMs, freeze.Culprit!.Name));
        var markers = Q("timeline.markers").Rows.Cast<MarkerRow>().ToArray();
        Assert.Equal(["gc", "exception", "contention", "freeze", "bookmark"], markers.Select(m => m.Kind));
        Assert.Equal((100.0, 8.0, "GC gen2"), (markers[0].StartMs, markers[0].DurationMs, markers[0].Label));
        var gc = (GcInfo)Q("gc.events").Info!;
        Assert.Equal((1, 8.0, 1400L), (gc.Gen2, gc.MaxPauseMs, gc.MaxHeapBytes!.Value));
        var group = (ExceptionGroupRow)Assert.Single(Q("exceptions.group").Rows);
        Assert.Equal(("Parser.Parse", 1L), (group.TopMethod!.Name, group.Count));
        // "My code only" is decided by the host, so `total` and the pages count only those groups.
        Assert.Equal(1, Q("exceptions.group", new() { MyCodeOnly = true }).Total);
        Assert.Equal(0, Q("exceptions.group", new() { MyCodeOnly = true, UserModules = ["Other"] }).Total);
        Assert.Equal(1, Q("exceptions.group", new() { UserModules = ["Other"] }).Total);
        Assert.True(((PoolInfo)Q("threads.list").Info!).Starvation.Suspected);
        var startup = (StartupInfo)Q("startup.summary").Info!;
        Assert.Equal((9.0, 4.0, 2.0), (startup.TimeToMainMs!.Value, startup.JitTotalMs!.Value, startup.AssemblyLoadTotalMs!.Value));

        var none = Q("exceptions.list", new() { Range = new(2000, 2500) });
        Assert.Empty(none.Rows);
        var past = Q("gc.events", new() { Offset = 5 });
        Assert.Equal((1, 0), (past.Total, past.Rows.Count));
        Assert.Equal("E_BAD_REQUEST", Assert.Throws<ProtocolException>(() => Q("counters.series")).Code);
    }

    [Fact]
    public void Pages_with_many_deep_stacks_stay_under_the_protocol_line_limit()
    {
        var cpu = new CpuCacheBuilder();
        var pump = cpu.Method(new("System.Windows.Threading.Dispatcher.PushFrameImpl()", "WindowsBase"));
        var wait = cpu.Method(new("MS.Win32.UnsafeNativeMethods.GetMessageW()", "WindowsBase"));
        var idle = cpu.Stack([wait, pump]);
        var events = new EventsBuilder();
        const int Sites = 150;
        var time = 0;
        for (var i = 0; i < Sites; i++)
        {
            var frames = Enumerable.Range(0, 30).Select(d => cpu.Method(new($"App.Some.Rather.Long.Namespace.Handler{i}.Level{d}({new string('x', 280)})", "App"))).Append(pump).ToList();
            var busy = cpu.Stack(frames);
            for (var k = 0; k < 10; k++) cpu.Add(1, time += 10, true, idle);
            for (var k = 0; k < 20; k++) cpu.Add(1, time += 10, true, busy);
            events.Runtime(ClrEventIds.AllocationTick, time, 1, n => n == "AllocationAmount64" ? 100_000L : n == "TypeName" ? "System.String" : null, new EventStack(busy.Node, -1));
        }
        var path = Path.Combine(_dir, "cpu.kca");
        cpu.Write(path, time + 1000, 0, 1, 1);
        var views = new RuntimeViews(new CpuViews(CpuData.TryLoad(path)!, _symbols), events.Build(1), _symbols, _dir);

        foreach (var view in new[] { "ui.freezes", "alloc.callsites" })
        {
            var whole = views.Query(new() { View = view, Limit = 500 }, default);
            Assert.True(JsonSerializer.SerializeToUtf8Bytes(whole, Json.Options).Length > ProtocolInfo.MaxLineBytes, "the test data must be too large for one line");
            var ids = new List<int>();
            var pages = 0;
            for (; ids.Count < Sites; pages++)
            {
                var page = PageBudget.Apply(views.Query(new() { View = view, Limit = 500, Offset = ids.Count }, default));
                Assert.InRange(JsonSerializer.SerializeToUtf8Bytes(page, Json.Options).Length, 1, ProtocolInfo.MaxLineBytes - 10_000);
                Assert.Equal(Sites, page.Total);
                Assert.NotEmpty(page.Rows);
                ids.AddRange(page.Rows.Select(r => r is FreezeRow f ? f.Id : ((AllocSiteRow)r).Id));
            }
            Assert.Equal(Enumerable.Range(1, Sites), ids);
            Assert.True(pages > 1);
        }
    }

    [Fact]
    public void Freeze_detection_is_reused_until_the_question_changes()
    {
        var views = Build();
        QueryResult Freezes(QueryParams q) => views.Query(q with { View = "ui.freezes" }, default);
        Assert.Single(Freezes(new()).Rows);
        // The samples stay on disk, so without them only a kept answer can be given.
        File.Delete(Path.Combine(_dir, "cpu.kca"));
        Assert.Single(Freezes(new()).Rows);
        Assert.Contains(views.Query(new() { View = "timeline.markers" }, default).Rows.Cast<MarkerRow>(), m => m.Kind == "freeze");
        Assert.ThrowsAny<IOException>(() => Freezes(new() { ThresholdMs = 200 }));
        Assert.ThrowsAny<IOException>(() => Freezes(new() { Threads = [2] }));
        Assert.ThrowsAny<IOException>(() => Freezes(new() { UserModules = ["Other"] }));
    }

    [Fact]
    public async Task The_baseline_of_a_comparison_is_read_once()
    {
        string Session(string id, int samples)
        {
            var dir = Directory.CreateDirectory(SessionStore.SessionDir(_dir, "ws", id)).FullName;
            SessionStore.Write(dir, new SessionInfo { SessionId = id, State = "analyzed" });
            File.WriteAllText(Path.Combine(dir, SessionStore.TraceFile), "not a trace");
            var cache = Directory.CreateDirectory(Path.Combine(dir, CpuService.CacheDir)).FullName;
            var cpu = new CpuCacheBuilder();
            var stack = cpu.Stack([cpu.Method(new("App.P.Work()", "App"))]);
            for (var i = 0; i < samples; i++) cpu.Add(1, i, false, stack);
            cpu.Write(Path.Combine(cache, CpuService.CacheFile), 1000, 0, 1, 1);
            new EventsBuilder().Build(1).Write(Path.Combine(cache, CpuService.EventCacheFile));
            return Path.Combine(cache, CpuService.CacheFile);
        }
        var before = Session("20260101-000000-aaaa", 10);
        Session("20260101-000000-bbbb", 20);
        using var service = new CpuService(new HeavyWorkGate(), (_, _) => Task.CompletedTask, new HostLog());
        Task<QueryResult> Diff(string? filter = null, bool myCode = false) => service.QueryAsync(new()
        {
            View = "cpu.diff", SessionsDir = _dir, WorkspaceKey = "ws", SessionId = "20260101-000000-bbbb",
            CompareSessionId = "20260101-000000-aaaa", Filter = filter, MyCodeOnly = myCode,
        }, 1, default);

        Assert.Equal(1, (await Diff()).Total);
        // Damage the baseline but keep its time stamp: only a kept table can answer now.
        var stamp = File.GetLastWriteTimeUtc(before);
        File.WriteAllText(before, "damaged");
        File.SetLastWriteTimeUtc(before, stamp);
        Assert.Equal(1, (await Diff()).Total);
        Assert.Equal(0, (await Diff("nothing")).Total);
        // Another filter of the samples needs the recording again.
        await Assert.ThrowsAnyAsync<ProtocolException>(() => Diff(myCode: true));
    }

    [Fact]
    public void A_record_limit_reports_when_it_was_reached()
    {
        var events = new EventsBuilder();
        for (var i = 0; i < EventsBuilder.MaxExceptions + 2; i++) events.Runtime(ClrEventIds.ExceptionThrown, i * 0.01, 1, _ => null, EventStack.None);
        var cpu = new CpuCacheBuilder { SampleLimit = 3 };
        var stack = cpu.Stack([cpu.Method(new("App.P.Work()", "App"))]);
        for (var i = 0; i < 10; i++) cpu.Add(1, i * 100, false, stack);
        var path = Path.Combine(_dir, "cpu.kca");
        cpu.Write(path, 2000, 0, 1, 1);
        var eventPath = Path.Combine(_dir, "events.kev");
        events.Build(1).Write(eventPath);
        var views = new RuntimeViews(new CpuViews(CpuData.TryLoad(path)!, _symbols), EventCache.TryLoad(eventPath)!, _symbols, _dir);

        var listed = views.Query(new() { View = "exceptions.list", Limit = 1 }, default);
        var info = (ExceptionInfo)listed.Info!;
        Assert.Equal((true, (double?)(EventsBuilder.MaxExceptions * 0.01)), (info.Capped, info.CutOffMs));
        Assert.Equal((true, (double?)300.0), (listed.Summary.Capped, listed.Summary.CappedAtMs));
        // The limit of one kind says nothing about the others.
        var allocations = (AllocInfo)views.Query(new() { View = "alloc.types" }, default).Info!;
        Assert.Equal((false, (double?)null), (allocations.Capped, allocations.CutOffMs));
        Assert.Null(((LockInfo)views.Query(new() { View = "locks.list" }, default).Info!).CutOffMs);
        Assert.Null(((GcInfo)views.Query(new() { View = "gc.events" }, default).Info!).CutOffMs);
    }

    [Fact]
    public void Down_sampling_keeps_peaks_and_merged_markers_keep_the_longest()
    {
        var views = Build();
        var working = views.Query(new() { View = "counters.series", Filter = "working-set", Points = 1 }, default).Series!.Single();
        Assert.Equal((20_000_000.0, 10_000_000.0), (working.V.Single()!.Value, working.Min!.Single()!.Value));
    }
}

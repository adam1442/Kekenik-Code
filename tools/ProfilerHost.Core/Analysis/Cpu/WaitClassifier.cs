using System.Collections.Concurrent;

namespace ProfilerHost.Core.Analysis.Cpu;

/// <summary>
/// The sample profiler only says "managed code" or "outside managed code". These tables turn the second case into
/// "waiting" where the method is known to block, and find the runtime's own parked threads. Maintained by hand:
/// add entries with a fixture or a recorded stack as evidence (CPU_ANALYSIS.md).
/// </summary>
public static class WaitClassifier
{
    /// <summary>How many frames from the top are searched: the blocking call is often under a P/Invoke stub.</summary>
    private const int Depth = 4;

    // Names without type arguments. They are also on the stack of work that merely runs on behalf of a task, so they
    // only mean "blocked on a task" when the thread is not running.
    private static readonly string[] BlockedOnly =
    [
        "System.Threading.Tasks.Task.get_Result", "System.Threading.Tasks.Task.GetResultCore",
        "System.Runtime.CompilerServices.TaskAwaiter.GetResult", "System.Runtime.CompilerServices.TaskAwaiter.HandleNonSuccess*",
        "System.Runtime.CompilerServices.TaskAwaiter.ValidateEnd",
    ];

    /// <summary>
    /// Every method known to block, for the CPU views (waiting or native) and for the freeze and lock views (why).
    /// "Type.Method" names; a trailing * matches any method name starting with the text. Kind null: the thread waits,
    /// but the method does not say what a freeze would be about.
    /// </summary>
    private static readonly (string? Kind, string[] Methods)[] Blocking =
    [
        ("sleep", ["System.Threading.Thread.Sleep*"]),
        ("syncOverAsync", ["System.Threading.Tasks.Task.Wait*", "System.Threading.Tasks.Task.InternalWait*",
            "System.Threading.Tasks.Task.SpinThenBlockingWait*", .. BlockedOnly]),
        ("lock", ["System.Threading.Monitor.Enter*", "System.Threading.Monitor.ReliableEnter*", "System.Threading.Monitor.TryEnter*",
            "System.Threading.Monitor.Wait*", "System.Threading.Monitor.ObjWait*", "System.Threading.Lock.*",
            "System.Threading.SemaphoreSlim.Wait*", "System.Threading.ReaderWriterLockSlim.*", "System.Threading.Mutex.*",
            "System.Threading.WaitHandle.Wait*", "System.Threading.ManualResetEventSlim.Wait*",
            "System.Threading.CountdownEvent.Wait*", "System.Threading.Barrier.SignalAndWait*", "System.Threading.Thread.Join*"]),
        ("syncIo", ["System.IO.RandomAccess.*", "System.IO.File.Read*", "System.IO.File.Write*", "System.IO.File.Open*",
            "System.IO.File.Append*", "System.IO.File.Copy*", "System.IO.FileStream.*", "System.IO.Strategies.*",
            "System.IO.StreamReader.Read*", "System.IO.StreamWriter.*", "System.IO.Directory.*",
            "System.IO.Pipes.PipeStream.Read*", "System.IO.Pipes.NamedPipeServerStream.WaitForConnection",
            "System.Diagnostics.Process.WaitForExit*",
            "System.Net.Sockets.Socket.Receive*", "System.Net.Sockets.Socket.Send*", "System.Net.Sockets.Socket.Connect*",
            "System.Net.Sockets.Socket.Accept*", "System.Net.Sockets.Socket.Poll", "System.Net.Sockets.Socket.Select",
            "System.Net.Sockets.NetworkStream.Read*", "System.Net.Http.HttpClient.Send*", "System.Net.Dns.GetHost*",
            "Microsoft.Data.SqlClient.*", "System.Data.SqlClient.*", "Interop+Kernel32.ReadFile", "Interop+Sys.Read", "Interop+Sys.Poll"]),
        (null, ["System.Threading.LowLevelLifoSemaphore.Wait*", "System.Threading.LowLevelMonitor.Wait*",
            "System.Console.ReadLine", "System.Console.ReadKey", "System.ConsolePal.ReadKey", "System.IO.StdInStreamReader.*",
            "System.Net.Sockets.SocketAsyncEngine.EventLoop",
            "MS.Win32.UnsafeNativeMethods.GetMessageW", "MS.Win32.UnsafeNativeMethods.MsgWaitForMultipleObjectsEx",
            "MS.Win32.UnsafeNativeMethods.WaitMessage", "System.Windows.Threading.Dispatcher.GetMessage",
            "System.Windows.Forms.Application+ComponentManager.*", "Interop+Kernel32.WaitForSingleObject"]),
    ];

    private static readonly ConcurrentDictionary<string, (bool Blocks, string? Kind, bool OnlyBlocked)> Known = new(StringComparer.Ordinal);

    /// <summary>What the table says about one "Type.Method" key (type arguments are ignored).</summary>
    public static (bool Blocks, string? Kind, bool OnlyBlocked) Lookup(string key) => Known.GetOrAdd(key, static k =>
    {
        var name = MethodNames.WithoutTypeArguments(k);
        foreach (var (kind, methods) in Blocking)
            foreach (var entry in methods)
                if (Matches(name, entry)) return (true, kind, BlockedOnly.Contains(entry));
        return default;
    });

    public static SampleKind Classify(bool external, IReadOnlyList<string> leafFirst)
    {
        if (!external) return SampleKind.Running;
        for (var i = 0; i < Math.Min(Depth, leafFirst.Count); i++)
            if (Lookup(leafFirst[i]).Blocks) return SampleKind.Waiting;
        return SampleKind.Native;
    }

    private static bool Matches(string method, string entry) =>
        entry[^1] == '*' ? method.StartsWith(entry.AsSpan(0, entry.Length - 1), StringComparison.Ordinal) : method == entry;

    /// <summary>
    /// Flags for a whole stack. A stack with user code is never idle. `CounterGroup` is the thread our own recording
    /// makes the runtime create, so it is hidden even while running.
    /// </summary>
    public static byte IdleFlags(IReadOnlyList<string> leafFirst, bool hasUserCode)
    {
        if (hasUserCode) return 0;
        var parked = false;
        var waits = false;
        foreach (var m in leafFirst)
        {
            if (m.StartsWith("System.Diagnostics.Tracing.CounterGroup.PollForValues", StringComparison.Ordinal)) return CpuData.NodeAlwaysIdle;
            if (m.StartsWith("System.Threading.LowLevelLifoSemaphore.Wait", StringComparison.Ordinal)) waits = true;
            if (m is "System.Threading.PortableThreadPool+WorkerThread.WorkerThreadStart") parked |= waits;
            if (m is "System.Threading.PortableThreadPool+GateThread.GateThreadStart" or "System.Threading.TimerQueue.TimerThread"
                or "System.Net.Sockets.SocketAsyncEngine.EventLoop" or "System.Threading.PortableThreadPool+IOCompletionPoller.Poll"
                or "System.Threading.PortableThreadPool+WaitThread.WaitThreadStart" or "System.GC.RunFinalizers")
                parked = true;
        }
        return parked ? CpuData.NodeIdleWhenWaiting : (byte)0;
    }
}

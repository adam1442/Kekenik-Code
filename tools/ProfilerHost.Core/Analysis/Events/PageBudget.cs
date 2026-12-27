using System.Text.Json;
using ProfilerHost.Core.Analysis.Cpu;
using ProfilerHost.Core.Protocol;

namespace ProfilerHost.Core.Analysis.Events;

/// <summary>
/// Rows that carry a stack, or hundreds of rows with long texts, can fill more than one protocol line. Their page is cut by size (`total` stays the full count);
/// the IDE asks for the rest with `offset`. Only for answers that go on the wire: the insight rules read whole pages.
/// </summary>
public static class PageBudget
{
    /// <summary>Leaves room under <see cref="ProtocolInfo.MaxLineBytes"/> for the series, the summary and the envelope.</summary>
    public const int MaxRowBytes = 800_000;

    public static QueryResult Apply(QueryResult result)
    {
        if (result.View is not ("ui.freezes" or "alloc.callsites" or "exceptions.group" or "locks.list")) return result;
        var bytes = 0;
        for (var i = 0; i < result.Rows.Count; i++)
        {
            bytes += JsonSerializer.SerializeToUtf8Bytes(result.Rows[i], result.Rows[i].GetType(), Json.Options).Length + 1;
            // At least one row, so that paging always moves on.
            if (bytes > MaxRowBytes && i > 0) return result with { Rows = result.Rows.Take(i).ToList() };
        }
        return result;
    }
}

using System.Diagnostics;
using XamlPreviewHost.Util;
using Xunit;

namespace XamlPreviewHost.Tests;

public class BindingErrorLogTests
{
    [Fact]
    public void Keeps_distinct_errors_without_hash_codes_and_counts_the_rest()
    {
        var log = new BindingErrorLog();
        for (int hash = 1; hash <= 2; hash++)
            log.TraceEvent(null, "s", TraceEventType.Error, 40, "BindingExpression path error: '{0}' on '{1}' (HashCode={2})", "Nope", "Grid", hash);
        log.TraceEvent(null, "s", TraceEventType.Warning, 1, "only a warning");
        var warnings = new List<string>();
        log.DrainTo(warnings);
        Assert.Equal("Binding error: BindingExpression path error: 'Nope' on 'Grid'", Assert.Single(warnings));

        for (int i = 0; i < BindingErrorLog.MaxMessages + 3; i++) log.TraceEvent(null, "s", TraceEventType.Error, 4, "error " + i);
        warnings.Clear();
        log.DrainTo(warnings);
        Assert.Equal(BindingErrorLog.MaxMessages + 1, warnings.Count);
        Assert.StartsWith("3 more", warnings[^1]);
    }

    [Fact]
    public void A_broken_format_string_is_kept_as_text()
    {
        var log = new BindingErrorLog();
        log.TraceEvent(null, "s", TraceEventType.Error, 1, "value {oops}", "x");
        var warnings = new List<string>();
        log.DrainTo(warnings);
        Assert.Equal("Binding error: value {oops}", Assert.Single(warnings));
    }
}

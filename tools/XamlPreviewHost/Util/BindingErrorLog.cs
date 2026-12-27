using System.Diagnostics;
using System.Text.RegularExpressions;

namespace XamlPreviewHost.Util;

/// <summary>
/// Collects WPF data binding errors of one render (PresentationTraceSources.DataBindingSource) as short, distinct
/// warnings. WPF-free: the renderer attaches it to the trace source.
/// </summary>
internal sealed class BindingErrorLog : TraceListener
{
    public const int MaxMessages = 10;
    private const int MaxLength = 300;
    private readonly List<string> messages = new();
    private int dropped;

    /// <summary>Forget what was collected (start of a render).</summary>
    public void Reset()
    {
        messages.Clear();
        dropped = 0;
    }

    public void DrainTo(List<string> warnings)
    {
        warnings.AddRange(messages);
        if (dropped > 0) warnings.Add($"{dropped} more binding error(s) not shown.");
        Reset();
    }

    public override void TraceEvent(TraceEventCache? eventCache, string source, TraceEventType eventType, int id, string? message) => Add(eventType, message);

    public override void TraceEvent(TraceEventCache? eventCache, string source, TraceEventType eventType, int id, string? format, params object?[]? args)
    {
        if (format == null) return;
        string text = format;
        try
        {
            if (args is { Length: > 0 }) text = string.Format(format, args);
        }
        catch (Exception e) when (e is not OutOfMemoryException)
        {
            // a project object's ToString threw, or the text holds braces: the raw format still says what failed
        }
        Add(eventType, text);
    }

    public override void Write(string? message) { }
    public override void WriteLine(string? message) { }

    private void Add(TraceEventType type, string? message)
    {
        if (type > TraceEventType.Error || string.IsNullOrWhiteSpace(message)) return;
        // Default control templates report this for items outside an ItemsControl; the XAML author cannot fix it.
        if (message.Contains("AncestorType='System.Windows.Controls.ItemsControl'") && message.Contains("ContentAlignment")) return;
        string text = "Binding error: " + Regex.Replace(message, @" \(HashCode=-?\d+\)", "").ReplaceLineEndings(" ").Trim();
        if (text.Length > MaxLength) text = text[..MaxLength] + "…";
        if (messages.Contains(text)) return;
        if (messages.Count < MaxMessages) messages.Add(text);
        else dropped++;
    }
}

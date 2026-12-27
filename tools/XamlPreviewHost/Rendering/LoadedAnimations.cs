namespace XamlPreviewHost.Rendering;

/// <summary>
/// WPF-free: the preview tree has no PresentationSource, so <c>Loaded</c> is never raised and its storyboards never run.
/// Raising it by hand would run project handlers and still show the first animation frame, so the case is only reported.
/// </summary>
internal static class LoadedAnimations
{
    public static List<string> Warnings(IEnumerable<XNode> roots)
    {
        var list = new List<string>();
        var stack = new Stack<XNode>(roots.Reverse());
        while (stack.Count > 0)
        {
            var n = stack.Pop();
            for (int i = n.Children.Count - 1; i >= 0; i--) stack.Push(n.Children[i]);
            var ev = n.Local == "EventTrigger" ? n.Attr("RoutedEvent") : null;
            if (ev == null || !XmlText.Decode(ev.Value).Trim().Split('.')[^1].Equals("Loaded", StringComparison.Ordinal)) continue;
            var inner = Descendants(n).ToList();
            if (!inner.Any(c => c.Local == "BeginStoryboard")) continue;
            var props = inner.Select(c => c.Attr("Storyboard.TargetProperty")).Where(a => a != null)
                .Select(a => XmlText.Decode(a!.Value)).Distinct().ToList();

            var owner = n.Parent;
            while (owner != null && owner.Local.Contains('.')) owner = owner.Parent;
            list.Add("Loaded animations do not run in the preview: <" + (owner?.Name ?? n.Name) + "> " +
                (props.Count > 0 ? "animates " + string.Join(", ", props) : "starts a storyboard") +
                ", so the initial state is shown (an element that starts with Opacity=\"0\" stays invisible).");
        }
        return list;
    }

    private static IEnumerable<XNode> Descendants(XNode n) => n.Children.SelectMany(c => Descendants(c).Prepend(c));
}

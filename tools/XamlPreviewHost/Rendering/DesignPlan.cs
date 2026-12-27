namespace XamlPreviewHost.Rendering;

/// <summary>WPF-free: which <c>d:X</c> attributes of an element take the place of the real <c>X</c>, and what must go with it.</summary>
internal sealed class DesignPlan
{
    /// <summary><c>d:X</c> attributes that become <c>X</c>.</summary>
    public readonly HashSet<XAttr> Promoted = new();
    /// <summary>Real attributes that are removed because a <c>d:</c> one replaces them.</summary>
    public readonly HashSet<XAttr> Replaced = new();
    /// <summary>Property elements that are removed for the same reason.</summary>
    public readonly HashSet<XNode> ReplacedElements = new();
    /// <summary>The element's own content (text and child elements) is replaced too.</summary>
    public bool ReplacesContent;

    /// <param name="designName">Local name of an attribute in the designer namespace, else null.</param>
    /// <param name="canSet">Whether the property can be set on this element.</param>
    public static DesignPlan For(XNode n, Func<XAttr, string?> designName, Func<string, bool> canSet)
    {
        var plan = new DesignPlan();
        foreach (var a in n.Attrs)
        {
            string? name = designName(a);
            if (name == null || !a.HasValue || name is "Name" or "Uid" || !canSet(name)) continue;
            string v = XmlText.Decode(a.Value).TrimStart();
            // {d:SampleData}, {d:DesignInstance} cannot be evaluated by XamlReader; only plain DataContext values are used.
            if (v.StartsWith('{') && (name == "DataContext" || v.Contains("SampleData") || v.Contains("DesignInstance") || v.Contains("DesignData"))) continue;

            plan.Promoted.Add(a);
            if (n.Attr(name) is { } real) plan.Replaced.Add(real);
            foreach (var c in n.Children)
                if (c.Local.EndsWith("." + name, StringComparison.Ordinal) || (name == "ItemsSource" && c.Local.EndsWith(".Items", StringComparison.Ordinal)))
                    plan.ReplacedElements.Add(c);
            if (name is "Content" or "Text" or "ItemsSource") plan.ReplacesContent = true;
        }
        return plan;
    }
}

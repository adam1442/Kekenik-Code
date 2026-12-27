using System.Text.RegularExpressions;

namespace XamlPreviewHost.Rendering;

/// <summary>What a restricted (project code not allowed) load takes out of a document before XamlReader sees it.</summary>
internal sealed class RestrictedPlan
{
    /// <summary>Elements to remove → (warning, element whose x:Key disappears with it).</summary>
    public readonly Dictionary<XNode, (string Reason, XNode Keyed)> Removed = new();
    public readonly HashSet<XAttr> Attrs = new();
    /// <summary>Data providers that match a safe pattern (exempt from the deny-list).</summary>
    public readonly HashSet<XNode> Allowed = new();
    public readonly List<string> Warnings = new();
}

/// <summary>
/// WPF-free rules for untrusted XAML (linked into XamlPreviewHost.Tests): which framework assemblies may be named, which data
/// providers are harmless, and which directives / references / compatibility constructs are stripped.
/// </summary>
internal static class XamlSafety
{
    private const string Presentation = "http://schemas.microsoft.com/winfx/2006/xaml/presentation";
    private const string X = "http://schemas.microsoft.com/winfx/2006/xaml";
    private const string Mc = "http://schemas.openxmlformats.org/markup-compatibility/2006";
    private const string Blend = "http://schemas.microsoft.com/expression/blend/2008";
    private const string Clr = "clr-namespace:";

    private static readonly HashSet<string> CoreAssemblies = new(StringComparer.OrdinalIgnoreCase)
    {
        "mscorlib", "System", "System.Runtime", "System.Private.CoreLib", "netstandard", "System.Collections",
        "System.Collections.NonGeneric", "System.ObjectModel",
    };

    // The core assemblies (and their type forwarders) reach far more than a preview needs.
    private static readonly HashSet<string> CoreNamespaces = new(StringComparer.Ordinal)
    {
        "System", "System.Collections", "System.Collections.Generic", "System.Collections.ObjectModel",
        "System.Collections.Specialized", "System.ComponentModel", "System.Globalization", "System.Text",
    };

    private static readonly HashSet<string> WpfAssemblies = new(StringComparer.OrdinalIgnoreCase)
    {
        "PresentationFramework", "PresentationCore", "WindowsBase", "System.Xaml", "System.Windows.Controls.Ribbon",
        "PresentationFramework.Fluent", "PresentationFramework.Aero", "PresentationFramework.Aero2",
        "PresentationFramework.AeroLite", "PresentationFramework.Classic", "PresentationFramework.Luna", "PresentationFramework.Royale",
    };

    private static readonly Regex ClrUri = new(@"^clr-namespace:(?<ns>[\w.]+)(;assembly=(?<asm>[\w.\-]+))?;?$", RegexOptions.CultureInvariant);
    private static readonly Regex PrefixRef = new(@"(?<![\w.])([A-Za-z_]\w*)\s*:(?=[A-Za-z_])", RegexOptions.CultureInvariant);
    private static readonly Regex DeniedExtension = new(@"\{\s*(\w+:)?(ObjectDataProvider|XmlDataProvider|XamlReader|ProcessStartInfo|Process)\b", RegexOptions.CultureInvariant);
    private static readonly Regex TypeExtension = new(@"^\{\s*(?<x>\w+):Type(Extension)?\s+(TypeName\s*=\s*)?(?<type>(\w+:)?\w+)\s*\}$", RegexOptions.CultureInvariant);

    /// <summary>Attributes whose text (not only a markup extension) can name a type.</summary>
    private static readonly HashSet<string> TypeValued = new(StringComparer.Ordinal) { "Property", "Path", "Type", "TypeName", "Member", "TypeArguments" };

    public static bool IsSafeAssembly(string name) => CoreAssemblies.Contains(name) || WpfAssemblies.Contains(name);

    /// <summary>A well-formed <c>clr-namespace:Ns;assembly=Name</c> of a safe framework assembly. Anything else is refused.</summary>
    public static bool IsSafeClr(string uri)
    {
        var m = ClrUri.Match(uri);
        if (!m.Success) return false;
        string asm = m.Groups["asm"].Value;
        return WpfAssemblies.Contains(asm) || (CoreAssemblies.Contains(asm) && CoreNamespaces.Contains(m.Groups["ns"].Value));
    }

    public static RestrictedPlan Analyze(IReadOnlyList<XNode> roots, string source)
    {
        var plan = new RestrictedPlan();
        foreach (var r in roots) Visit(r, new Ns(null, r), source, plan);
        return plan;
    }

    private sealed class Ns
    {
        private readonly Ns? parent;
        private readonly Dictionary<string, string> map = new(StringComparer.Ordinal);

        public Ns(Ns? parent, XNode n)
        {
            this.parent = parent;
            foreach (var a in n.Attrs)
            {
                if (a.Name == "xmlns") map[""] = XmlText.Decode(a.Value);
                else if (a.Name.StartsWith("xmlns:", StringComparison.Ordinal)) map[a.Name.Substring(6)] = XmlText.Decode(a.Value);
            }
        }

        public string? Lookup(string prefix)
        {
            for (var s = this; s != null; s = s.parent)
                if (s.map.TryGetValue(prefix, out var uri)) return uri;
            return null;
        }

        public bool Unsafe(string prefix) => Lookup(prefix) is { } u && u.TrimStart().StartsWith(Clr, StringComparison.OrdinalIgnoreCase) && !IsSafeClr(u);
    }

    private static (string Prefix, string Local) Split(string name)
    {
        int i = name.IndexOf(':');
        return i < 0 ? ("", name) : (name.Substring(0, i), name.Substring(i + 1));
    }

    private static bool IsXmlns(XAttr a) => a.Name == "xmlns" || a.Name.StartsWith("xmlns:", StringComparison.Ordinal);

    private static void Visit(XNode n, Ns ns, string src, RestrictedPlan plan)
    {
        string? uri = ns.Lookup(n.Prefix);
        string local = n.Local;

        // Compatibility switches make the parser read content the preprocessor treats as ignorable.
        if (uri == Mc && local == "AlternateContent")
        {
            Drop(n, plan, "<" + n.Name + "> removed: compatibility switches are not evaluated in restricted preview.");
            return;
        }
        if (uri == X && local is "Arguments" or "FactoryMethod")
        {
            DropOwner(n, n.Parent, plan);
            return;
        }
        if (uri == X && local == "XData")
        {
            if (n.Parent == null || !plan.Allowed.Contains(n.Parent)) Drop(n, plan, "<" + n.Name + "> removed: inline data is only allowed in an XmlDataProvider.");
            return; // raw data, never inspected or rewritten
        }
        if (local == "ObjectDataProvider" && uri == Presentation && IsEnumValues(n, ns, src)) plan.Allowed.Add(n);
        if (local == "XmlDataProvider" && uri == Presentation && IsInlineXml(n, ns, src)) plan.Allowed.Add(n);

        bool isXElement = uri == X;
        // The reference must be where it can be checked: in the attribute, not in the content or a property element.
        string? required = !isXElement ? null : local is "Static" or "StaticExtension" ? "Member" : local is "Type" or "TypeExtension" ? "TypeName" : null;
        if (required != null && ((n.Attr(required) ?? n.Attr("Type")) == null || n.Children.Count > 0))
        {
            Drop(n, plan, "<" + n.Name + "> removed: only the " + required + "=\"…\" form is allowed in restricted preview.");
            return;
        }
        // <Style.TargetType>p:T</Style.TargetType>, <Setter.Property>p:T.Name</Setter.Property>
        int dot = local.LastIndexOf('.');
        if (dot > 0 && n.Parent != null && n.Children.Count == 0 && n.EndTagStart >= 0 && local.Substring(dot + 1) is var prop && (TypeValued.Contains(prop) || prop is "TargetType" or "DataType")
            && RefersToUnsafe(prop, XmlText.Decode(src.Substring(n.TagEnd, n.EndTagStart - n.TagEnd)).Trim(), ns))
        {
            Drop(n.Parent, plan, "<" + n.Parent.Name + "> removed: it targets a type from an unresolved namespace.");
            return;
        }

        foreach (var a in n.Attrs)
        {
            if (IsXmlns(a)) continue;
            var (ap, al) = Split(a.Name);
            string? auri = ap.Length == 0 ? null : ns.Lookup(ap);
            if (auri == X && al == "FactoryMethod")
            {
                plan.Attrs.Add(a);
                if (n.Parent != null)
                {
                    DropOwner(n, n, plan);
                    return;
                }
                plan.Warnings.Add("x:FactoryMethod was removed: it runs code and the preview is restricted (project code was not allowed).");
                continue;
            }
            if (auri == Mc && al == "ProcessContent")
            {
                plan.Attrs.Add(a);
                continue;
            }
            if (!RefersToUnsafe(al, XmlText.Decode(a.Value), ns)) continue;
            // Half a style or template is worse than none.
            if (isXElement || al is "TypeArguments" or "TargetType" or "DataType")
            {
                if (n.Parent != null)
                {
                    Drop(n, plan, al is "TargetType" or "DataType"
                        ? "<" + n.Name + "> removed: it targets a type from an unresolved namespace."
                        : "<" + n.Name + "> removed: '" + XmlText.Decode(a.Value) + "' is not a safe framework type and the preview is restricted (project code was not allowed).");
                    return;
                }
            }
            plan.Attrs.Add(a);
            // {d:DesignInstance local:Vm} is in almost every view: dropping it changes nothing, so it is not worth a warning.
            if (auri != Blend) plan.Warnings.Add("Attribute '" + a.Name + "' removed: it refers to something that is not a safe framework type, and the preview is restricted (project code was not allowed).");
        }

        foreach (var c in n.Children) Visit(c, new Ns(ns, c), src, plan);
    }

    private static bool RefersToUnsafe(string attr, string value, Ns ns)
    {
        bool markup = value.StartsWith('{') && !value.StartsWith("{}", StringComparison.Ordinal);
        if (!markup && !TypeValued.Contains(attr) && attr is not ("TargetType" or "DataType")) return false;
        if (markup)
        {
            value = value.Replace("\\", ""); // the markup extension parser reads "s\ys:" as "sys:"
            if (DeniedExtension.IsMatch(value)) return true;
        }
        foreach (Match m in PrefixRef.Matches(value))
            if (ns.Unsafe(m.Groups[1].Value)) return true;
        return false;
    }

    private static void Drop(XNode n, RestrictedPlan plan, string reason, XNode? keyed = null)
    {
        keyed ??= n;
        // A property element left empty would not parse.
        while (n.Parent is { Parent: not null } p && p.Local.Contains('.') && p.Children.Count == 1) n = p;
        plan.Removed[n] = (reason, keyed);
    }

    /// <summary>An object that needs a factory or constructor arguments cannot be built without them: it goes as a whole.</summary>
    private static void DropOwner(XNode directive, XNode? owner, RestrictedPlan plan)
    {
        if (owner is { Parent: not null })
            Drop(owner, plan, "<" + owner.Name + "> removed: x:FactoryMethod / x:Arguments can run code and the preview is restricted (project code was not allowed).");
        else if (directive != owner)
            Drop(directive, plan, "<" + directive.Name + "> removed: it can run code and the preview is restricted (project code was not allowed).");
    }

    /// <summary>Only whitespace and comments between the child elements.</summary>
    private static bool NoText(XNode n, string src)
    {
        if (n.EndTagStart < 0) return true;
        int pos = n.TagEnd;
        foreach (var c in n.Children)
        {
            if (!Blank(src, pos, c.TagStart)) return false;
            pos = c.ElementEnd;
        }
        return Blank(src, pos, n.EndTagStart);
    }

    private static bool Blank(string src, int from, int to) =>
        to <= from || Regex.Replace(src.Substring(from, to - from), "<!--.*?-->", "", RegexOptions.Singleline).Trim().Length == 0;

    /// <summary>Only xmlns, x:Key / x:Name and the listed unprefixed attributes (so no d: value can be promoted onto it).</summary>
    private static bool OnlyAttrs(XNode n, Ns ns, params string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var a in n.Attrs)
        {
            if (IsXmlns(a)) continue;
            var (ap, al) = Split(a.Name);
            if (ap.Length == 0 ? !allowed.Contains(al) : ns.Lookup(ap) != X || al is not ("Key" or "Name")) return false;
            if (!seen.Add(al)) return false;
        }
        return true;
    }

    private static string? Value(XNode n, string name) => n.Attr(name) is { } a ? XmlText.Decode(a.Value).Trim() : null;

    /// <summary><c>ObjectDataProvider MethodName="GetValues" ObjectType="{x:Type sys:Enum}"</c> with one x:Type parameter.</summary>
    private static bool IsEnumValues(XNode n, Ns ns, string src)
    {
        if (!OnlyAttrs(n, ns, "MethodName", "ObjectType") || Value(n, "MethodName") != "GetValues") return false;
        var m = TypeExtension.Match(Value(n, "ObjectType") ?? "");
        if (!m.Success || ns.Lookup(m.Groups["x"].Value) != X) return false;
        var (ep, el) = Split(m.Groups["type"].Value);
        string? enumUri = ns.Lookup(ep);
        if (el != "Enum" || enumUri == null || !IsSafeClr(enumUri) || !enumUri.StartsWith(Clr + "System;", StringComparison.Ordinal)) return false;

        if (n.Children.Count != 1 || !NoText(n, src)) return false;
        var parameters = n.Children[0];
        var pns = new Ns(ns, parameters);
        if (parameters.Local != "ObjectDataProvider.MethodParameters" || pns.Lookup(parameters.Prefix) != Presentation) return false;
        if (parameters.Attrs.Any(a => !IsXmlns(a)) || parameters.Children.Count != 1 || !NoText(parameters, src)) return false;

        var type = parameters.Children[0];
        var tns = new Ns(pns, type);
        if (type.Local is not ("Type" or "TypeExtension") || tns.Lookup(type.Prefix) != X || type.Children.Count != 0 || !NoText(type, src)) return false;
        var attrs = type.Attrs.Where(a => !IsXmlns(a)).ToList();
        if (attrs.Count != 1 || attrs[0].Name != "TypeName") return false;
        var (tp, _) = Split(XmlText.Decode(attrs[0].Value).Trim());
        string? typeUri = tns.Lookup(tp);
        return typeUri == Presentation || (typeUri != null && IsSafeClr(typeUri));
    }

    /// <summary><c>XmlDataProvider</c> whose data is an inline <c>x:XData</c>: no Source, nothing is fetched.</summary>
    private static bool IsInlineXml(XNode n, Ns ns, string src)
    {
        if (!OnlyAttrs(n, ns, "XPath", "IsAsynchronous", "IsInitialLoadEnabled") || n.Children.Count != 1 || !NoText(n, src)) return false;
        var data = n.Children[0];
        var dns = new Ns(ns, data);
        return data.Local == "XData" && dns.Lookup(data.Prefix) == X && data.Attrs.All(IsXmlns);
    }
}

using System.Text.RegularExpressions;

namespace XamlPreviewHost.Rendering;

/// <summary>WPF-free: references to the <c>Window</c> type point at the stand-in that takes its place in the preview.</summary>
internal static class WindowRewriter
{
    public const string Prefix = "kkpw";
    public const string TypeName = Prefix + ":PreviewWindow";

    private static readonly Regex TypeRef = new(
        @"(\b\w+:Type\s+(?:TypeName\s*=\s*)?|\bAncestorType\s*=\s*)Window(?=\s*[,}])", RegexOptions.CultureInvariant);

    /// <summary>The value of attribute <paramref name="name"/>, assuming the default namespace is presentation.</summary>
    public static string Value(string name, string value)
    {
        if (name is "TargetType" or "AncestorType" or "TypeName" && value.Trim() == "Window") return TypeName;
        return value.Contains('{') ? TypeRef.Replace(value, "${1}" + TypeName) : value;
    }
}

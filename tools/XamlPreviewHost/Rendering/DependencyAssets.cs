using System.Reflection;
using System.Runtime.Loader;
using XamlPreviewHost.Util;

namespace XamlPreviewHost.Rendering;

/// <summary>
/// WPF-free (linked into XamlPreviewHost.Tests): where the build of a project says its dependencies are (<c>deps.json</c>,
/// including the platform-specific assets below <c>runtimes/</c>), through <see cref="AssemblyDependencyResolver"/>.
/// </summary>
internal sealed class DependencyAssets
{
    private readonly AssemblyDependencyResolver? resolver;
    private readonly string dir;

    public DependencyAssets(string mainDll)
    {
        dir = Path.GetDirectoryName(mainDll) ?? ".";
        try { resolver = new AssemblyDependencyResolver(mainDll); }
        catch (Exception e) { Log.Write("deps.json of " + Path.GetFileName(mainDll) + " not usable: " + e.Message); }
    }

    public string? Resolve(string name)
    {
        try
        {
            string? p = resolver?.ResolveAssemblyToPath(new AssemblyName(name));
            return p != null && File.Exists(p) ? p : null;
        }
        catch { return null; }
    }

    /// <summary>
    /// Assemblies below <c>runtimes/</c> that this platform uses. The file of the same name in the output folder, if any, is
    /// only the portable stub (it throws PlatformNotSupportedException), so these replace it.
    /// </summary>
    public IEnumerable<(string Name, string Path)> RuntimeSpecific()
    {
        string root = System.IO.Path.Combine(dir, "runtimes");
        if (!Directory.Exists(root)) yield break;
        var names = Directory.EnumerateFiles(root, "*.dll", SearchOption.AllDirectories).Take(512)
            .Select(f => System.IO.Path.GetFileNameWithoutExtension(f)).Distinct(StringComparer.OrdinalIgnoreCase);
        foreach (var name in names)
        {
            string? p = Resolve(name);
            if (p != null && System.IO.Path.GetFullPath(p).StartsWith(System.IO.Path.GetFullPath(root), StringComparison.OrdinalIgnoreCase))
                yield return (name, p);
        }
    }
}

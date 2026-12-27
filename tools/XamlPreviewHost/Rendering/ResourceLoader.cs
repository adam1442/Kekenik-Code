using System.Windows;
using XamlPreviewHost.Protocol;

namespace XamlPreviewHost.Rendering;

/// <summary>
/// Loads App.xaml's Application.Resources and the listed dictionaries (plus their merged dictionaries, flattened in order)
/// into ONE private dictionary. Parsed dictionaries are cached (bounded, validated by file time + length).
/// Missing files / parse errors are warnings and never abort the render.
/// </summary>
internal sealed class ResourceLoader
{
    private const int MaxDepth = 8;

    private readonly DictionaryCache<ResourceDictionary> cache = new();

    public Session Begin(ResourceDictionary priv, PathResolver paths, TypeResolver tr, List<string> warnings, bool allowExternal, bool restrictive)
    {
        cache.BeginRender();
        return new(this, priv, paths, tr, warnings, allowExternal, restrictive);
    }

    public void ClearCache() => cache.Clear();

    /// <summary>App.xaml -> text of a stand-alone ResourceDictionary containing Application.Resources (null if none).</summary>
    public static string? AppXamlToDictionaryText(string text)
    {
        var roots = XmlScanner.Scan(text);
        if (roots.Count == 0 || roots[0].Local != "Application") return null;
        var root = roots[0];
        var resNode = root.Children.FirstOrDefault(c => c.Local == "Application.Resources");
        if (resNode == null) return null;

        var decls = root.Attrs.Where(a => a.Name == "xmlns" || a.Name.StartsWith("xmlns:", StringComparison.Ordinal) || a.Name.EndsWith(":Ignorable", StringComparison.Ordinal)).ToList();
        static string Render(IEnumerable<XAttr> attrs) =>
            string.Concat(attrs.Select(a => " " + a.Name + "=" + a.Quote + a.Value + a.Quote));

        if (resNode.Children.Count == 1 && resNode.Children[0].Local == "ResourceDictionary")
        {
            var rd = resNode.Children[0];
            var have = new HashSet<string>(rd.Attrs.Select(a => a.Name), StringComparer.Ordinal);
            string extra = Render(decls.Where(a => !have.Contains(a.Name)));
            return text.Substring(rd.TagStart, rd.NameEnd - rd.TagStart) + extra + text.Substring(rd.NameEnd, rd.ElementEnd - rd.NameEnd);
        }
        string inner = resNode.EndTagStart < 0 ? "" : text.Substring(resNode.TagEnd, resNode.EndTagStart - resNode.TagEnd);
        return "<ResourceDictionary" + Render(decls) + ">" + inner + "</ResourceDictionary>";
    }

    public sealed class Session
    {
        private readonly ResourceLoader owner;
        private readonly ResourceDictionary priv;
        private readonly PathResolver paths;
        private readonly TypeResolver tr;
        private readonly List<string> warnings;
        private readonly bool allowExternal;
        private readonly bool restrictive;
        /// <summary>Signature of every file handled in this render (also the guard against cycles).</summary>
        private readonly Dictionary<string, string> visited = new(StringComparer.OrdinalIgnoreCase);
        /// <summary>Running signature of everything merged so far (what a StaticResource can see).</summary>
        private string context = "";

        public string AssemblyReason { get; set; } = AssemblyHints.Reason(AssemblyStatus.NotRequested);
        public int WpfMajor { get; set; } = int.MaxValue;
        /// <summary>Source expansion for dictionaries (templates that use user controls).</summary>
        public SourceCatalog? Sources { get; set; }
        public ICollection<PlaceholderInfo>? Placeholders { get; set; }
        /// <summary>Unsaved editor buffers; they win over the files on disk.</summary>
        public SourceCatalog? Buffers { get; set; }
        /// <summary>Every dictionary file this render loaded or tried to load (response field dependencyFiles).</summary>
        public SortedSet<string> Loaded { get; } = new(StringComparer.OrdinalIgnoreCase);
        /// <summary>Response field sourceFiles: a cached dictionary still reports what it was parsed from.</summary>
        public ICollection<string>? SourceFiles { get; set; }
        /// <summary>The theme below every dictionary; values parsed under another theme are not reused.</summary>
        public string Theme { set => context = value; }

        internal Session(ResourceLoader owner, ResourceDictionary priv, PathResolver paths, TypeResolver tr, List<string> warnings, bool allowExternal, bool restrictive)
        {
            this.owner = owner;
            this.priv = priv;
            this.paths = paths;
            this.tr = tr;
            this.warnings = warnings;
            this.allowExternal = allowExternal;
            this.restrictive = restrictive;
        }

        /// <param name="skipPath">The document being previewed (never load it as its own resource).</param>
        public void AddAppAndListed(Request req, string? skipPath)
        {
            string? app = req.AppXamlPath;
            if (string.IsNullOrWhiteSpace(app) && paths.ProjectDir != null) app = Path.Combine(paths.ProjectDir, "App.xaml");
            if (!string.IsNullOrWhiteSpace(app) && !paths.IsBlocked(app) && (Buffers?.Buffer(app) != null || File.Exists(app)) && !SamePath(app, skipPath)) AddFile(app, 0, true);

            if (req.ResourceDictionaries == null) return;
            int n = 0;
            foreach (var p in req.ResourceDictionaries)
            {
                if (++n > 64)
                {
                    warnings.Add("Only the first 64 resource dictionaries are loaded.");
                    break;
                }
                if (string.IsNullOrWhiteSpace(p) || SamePath(p, skipPath)) continue;
                AddFile(p, 0, false);
            }
        }

        public void AddRefs(IEnumerable<string> refs)
        {
            foreach (var r in refs) AddFile(r, 1, false);
        }

        private static bool SamePath(string a, string? b)
        {
            if (b == null) return false;
            try { return string.Equals(Path.GetFullPath(a), Path.GetFullPath(b), StringComparison.OrdinalIgnoreCase); }
            catch { return false; }
        }

        /// <returns>Signature of the file and everything its values came from.</returns>
        private string AddFile(string path, int depth, bool isApp)
        {
            if (paths.IsBlocked(path))
            {
                warnings.Add("Resource '" + path + "' skipped: network access is disabled.");
                return Stamps.Missing;
            }
            string full;
            try { full = Path.GetFullPath(path); }
            catch
            {
                warnings.Add("Invalid resource path '" + path + "'.");
                return Stamps.Missing;
            }
            string name = Path.GetFileName(full);
            string id = full + (isApp ? "#app" : "");
            if (visited.TryGetValue(id, out var known)) return known;
            visited[id] = "cycle";
            if (depth > MaxDepth)
            {
                warnings.Add(name + ": merged dictionaries are nested too deeply.");
                return Stamps.Missing;
            }
            Loaded.Add(full);
            string? buffer = Buffers?.Buffer(full);
            string stamp = Stamps.Of(full, buffer);
            if (stamp == Stamps.Missing)
            {
                warnings.Add("Resource file not found: " + full);
                return visited[id] = Stamps.Missing;
            }

            // Buffers are not part of the key: each entry is checked against the ones it was made from.
            string key = id + (allowExternal ? "|asm" : "|no") + (restrictive ? "|r" : "|p") + Sources?.Signature;
            var hit = owner.cache.Find(key);
            if (hit != null && hit.Stamp == stamp)
            {
                var nestedNow = new List<string>();
                foreach (var n in hit.Nested) nestedNow.Add(AddFile(n, depth + 1, false));
                if (hit.Dependencies == Signature(nestedNow, hit))
                {
                    foreach (var f in hit.Sources) SourceFiles?.Add(f);
                    owner.cache.Touch(hit);
                    return Merge(id, hit.Value, Stamps.Combine(new[] { stamp, hit.Dependencies }));
                }
            }

            string text = (buffer ?? File.ReadAllText(full)).TrimStart('\uFEFF');
            if (isApp)
            {
                string? converted = AppXamlToDictionaryText(text);
                if (converted == null) return visited[id] = stamp; // App.xaml without Application.Resources
                text = converted;
            }

            var opts = new PreprocessOptions { AssignUids = false, PromoteDesign = false, TolerateUnknown = true, AllowExternalPack = allowExternal, AssemblyReason = AssemblyReason, WpfMajor = WpfMajor, Sources = Sources, ContextRoot = paths.ProjectDir, Placeholders = Placeholders };
            var entry = new DictionaryCache<ResourceDictionary>.Entry { Stamp = stamp, Chars = text.Length, UsesContext = text.Contains("StaticResource", StringComparison.Ordinal) };
            var nested = new List<string>();
            var local = new List<string>();
            bool unresolved = false;
            var outerReads = Buffers?.Reads;
            var reads = new List<string>();
            if (Buffers != null) Buffers.Reads = reads;
            LoadOutcome outcome;
            try
            {
                outcome = XamlLoader.Load(
                    text, opts, tr, new PathResolver(Path.GetDirectoryName(full), paths.ProjectDir), new Uri(full),
                    pre =>
                    {
                        // XamlLoader may preprocess twice (tolerant retry): start the lists again.
                        entry.Nested.Clear();
                        nested.Clear();
                        entry.Assets = pre.AssetFiles.ToList();
                        unresolved = pre.Unresolved;
                        foreach (var r in pre.DictionaryRefs)
                        {
                            entry.Nested.Add(r);
                            nested.Add(AddFile(r, depth + 1, false));
                        }
                    },
                    local, restrictive);
            }
            finally
            {
                if (Buffers != null) Buffers.Reads = outerReads;
                outerReads?.AddRange(reads);
            }

            foreach (var w in local) warnings.Add(name + ": " + w);
            if (outcome.Error != null)
            {
                string where = outcome.Error.Line.HasValue ? "(" + outcome.Error.Line + ")" : "";
                warnings.Add(name + where + ": " + outcome.Error.Message);
                return visited[id] = stamp;
            }
            if (outcome.Root is not ResourceDictionary rd)
            {
                warnings.Add(name + ": root element is " + (outcome.Root?.GetType().Name ?? "null") + ", expected ResourceDictionary.");
                return visited[id] = stamp;
            }
            entry.Value = rd;
            entry.Sources = reads;
            entry.Dependencies = Signature(nested, entry);
            // A missing reference may appear later without this file changing: parse again next time.
            if (unresolved) owner.cache.Remove(key);
            else owner.cache.Store(key, entry);
            return Merge(id, rd, Stamps.Combine(new[] { stamp, entry.Dependencies }));
        }

        private string Merge(string id, ResourceDictionary dict, string signature)
        {
            priv.MergedDictionaries.Add(dict);
            context = Stamps.Combine(new[] { context, signature });
            return visited[id] = signature;
        }

        private string Signature(IEnumerable<string> nested, DictionaryCache<ResourceDictionary>.Entry e) =>
            Stamps.Combine(nested
                .Concat(e.Sources.Concat(e.Assets).Select(f => Stamps.Of(f, Buffers?.Buffer(f))))
                .Append(e.UsesContext ? context : ""));
    }
}

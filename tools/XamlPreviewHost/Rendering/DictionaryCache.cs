// WPF-free (linked into tools/XamlPreviewHost.Tests): the bounded cache of parsed resource dictionaries and the signatures
// that decide whether an entry may be reused.
using System.Security.Cryptography;
using System.Text;

namespace XamlPreviewHost.Rendering;

internal sealed class DictionaryCache<T> where T : class
{
    public sealed class Entry
    {
        public T Value = null!;
        /// <summary>Stamp of the dictionary's own buffer or file.</summary>
        public string Stamp = "";
        /// <summary>Signature of everything else the parsed values came from.</summary>
        public string Dependencies = "";
        /// <summary>Merged dictionaries, in order (loaded again before the entry is checked).</summary>
        public List<string> Nested = new();
        /// <summary>Source files and pictures that were read while parsing.</summary>
        public List<string> Sources = new();
        public List<string> Assets = new();
        /// <summary>Values may come from dictionaries loaded earlier (StaticResource).</summary>
        public bool UsesContext;
        public long Chars;
        internal long Render;
        internal long LastUse;
    }

    private readonly Dictionary<string, Entry> entries = new(StringComparer.OrdinalIgnoreCase);
    private readonly int maxEntries;
    private readonly long maxChars;
    private long chars;
    private long clock;
    private long render;

    // The editor lists up to 64 dictionaries and each may merge more: the bound must be well above that.
    public DictionaryCache(int maxEntries = 192, long maxChars = 8 * 1024 * 1024)
    {
        this.maxEntries = maxEntries;
        this.maxChars = maxChars;
    }

    public int Count => entries.Count;

    /// <summary>Entries used since this call are never evicted: a render larger than the bound must not thrash itself.</summary>
    public void BeginRender()
    {
        render++;
        Trim();
    }

    public Entry? Find(string key) => entries.TryGetValue(key, out var e) ? e : null;

    public void Touch(Entry e)
    {
        e.Render = render;
        e.LastUse = ++clock;
    }

    public void Store(string key, Entry e)
    {
        Remove(key);
        entries[key] = e;
        chars += e.Chars;
        Touch(e);
        Trim();
    }

    public void Remove(string key)
    {
        if (entries.Remove(key, out var old)) chars -= old.Chars;
    }

    public void Clear()
    {
        entries.Clear();
        chars = 0;
    }

    private void Trim()
    {
        while (entries.Count > maxEntries || chars > maxChars)
        {
            string? oldest = null;
            long best = long.MaxValue;
            foreach (var kv in entries)
                if (kv.Value.Render != render && kv.Value.LastUse < best) (oldest, best) = (kv.Key, kv.Value.LastUse);
            if (oldest == null) return;
            Remove(oldest);
        }
    }
}

internal static class Stamps
{
    public const string Missing = "-";

    /// <summary>Unsaved text when there is one, else file time + length.</summary>
    public static string Of(string path, string? buffer)
    {
        if (buffer != null) return "b:" + Hash(buffer);
        try
        {
            var info = new FileInfo(path);
            return info.Exists ? "f:" + info.LastWriteTimeUtc.Ticks + ":" + info.Length : Missing;
        }
        catch { return Missing; }
    }

    public static string Combine(IEnumerable<string> parts) => Hash(string.Join("\n", parts));

    public static string Hash(string s) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(s)), 0, 8);
}

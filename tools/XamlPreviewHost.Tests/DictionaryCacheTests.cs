using XamlPreviewHost.Rendering;
using Xunit;

namespace XamlPreviewHost.Tests;

public class DictionaryCacheTests
{
    private static DictionaryCache<string>.Entry E(long chars = 1) => new() { Value = "v", Chars = chars };

    [Fact]
    public void ASetOf64DictionariesRenderedInOrderStaysCached()
    {
        var c = new DictionaryCache<string>();
        for (int render = 0; render < 3; render++)
        {
            c.BeginRender();
            for (int i = 0; i < 65; i++)
            {
                var hit = c.Find("d" + i);
                Assert.Equal(render > 0, hit != null);
                if (hit == null) c.Store("d" + i, E());
                else c.Touch(hit);
            }
        }
    }

    [Fact]
    public void OldEntriesLeaveWhenACountOrSizeBoundIsExceededButNeverThoseOfTheRunningRender()
    {
        var c = new DictionaryCache<string>(2, 100);
        c.BeginRender();
        c.Store("a", E());
        c.Store("b", E());
        c.Store("c", E());
        Assert.Equal(3, c.Count);
        c.BeginRender();
        Assert.Equal(2, c.Count);
        Assert.Null(c.Find("a"));
        c.Store("big", E(200));
        Assert.Equal(1, c.Count);
        c.BeginRender();
        Assert.Equal(0, c.Count);
    }

    [Fact]
    public void ABufferWinsOverTheFileAndOnlyItsOwnTextChangesTheStamp()
    {
        string path = Path.GetTempFileName();
        try
        {
            File.WriteAllText(path, "one");
            string disk = Stamps.Of(path, null);
            Assert.StartsWith("f:", disk);
            Assert.NotEqual(disk, Stamps.Of(path, "one"));
            Assert.Equal(Stamps.Of(path, "two"), Stamps.Of("other", "two"));
            Assert.NotEqual(Stamps.Of(path, "two"), Stamps.Of(path, "three"));
            File.WriteAllText(path, "three");
            Assert.NotEqual(disk, Stamps.Of(path, null));
        }
        finally { File.Delete(path); }
        Assert.Equal(Stamps.Missing, Stamps.Of(path, null));
    }

    [Fact]
    public void SourceCatalogReportsBuffersAndReadsWithoutChangingItsSignature()
    {
        string dir = Directory.CreateTempSubdirectory().FullName;
        try
        {
            string file = Path.Combine(dir, "A.xaml");
            var types = new[] { new SourceTypeInfo { Type = "App.A", File = file } };
            var clean = new SourceCatalog(types, null, new[] { dir });
            var dirty = new SourceCatalog(types, new[] { new SourceBuffer { Path = file, Text = "<A/>" } }, new[] { dir });
            Assert.Equal(clean.Signature, dirty.Signature);
            Assert.Null(clean.Buffer(file));
            Assert.Equal("<A/>", dirty.Buffer(file));
            dirty.Reads = new();
            Assert.Equal("<A/>", dirty.Read(file, out _));
            Assert.Equal(new[] { file }, dirty.Reads);
        }
        finally { Directory.Delete(dir, true); }
    }
}

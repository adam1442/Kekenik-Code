using XamlPreviewHost.Rendering;
using Xunit;

namespace XamlPreviewHost.Tests;

public sealed class DependencyAssetsTests : IDisposable
{
    private readonly string dir = Directory.CreateTempSubdirectory("kk-deps-").FullName;

    public void Dispose() => Directory.Delete(dir, true);

    private string Write(string relative, string text = "x")
    {
        string p = Path.Combine(dir, relative);
        Directory.CreateDirectory(Path.GetDirectoryName(p)!);
        File.WriteAllText(p, text);
        return p;
    }

    [Fact]
    public void Takes_the_platform_asset_of_deps_json_over_the_portable_stub()
    {
        string rid = OperatingSystem.IsWindows() ? "win" : "unix";
        string main = Write("App.dll");
        Write("Lib.dll", "stub");
        string real = Write($"runtimes/{rid}/lib/net8.0/Lib.dll");
        Write("runtimes/nowhere/lib/net8.0/Other.dll");
        Write("App.deps.json", $$"""
            {
              "runtimeTarget": { "name": ".NETCoreApp,Version=v8.0" },
              "targets": { ".NETCoreApp,Version=v8.0": {
                "App/1.0.0": { "runtime": { "App.dll": {} }, "dependencies": { "Lib": "1.0.0" } },
                "Lib/1.0.0": { "runtime": { "Lib.dll": {} },
                  "runtimeTargets": { "runtimes/{{rid}}/lib/net8.0/Lib.dll": { "rid": "{{rid}}", "assetType": "runtime" } } }
              } },
              "libraries": {
                "App/1.0.0": { "type": "project", "serviceable": false, "sha512": "" },
                "Lib/1.0.0": { "type": "project", "serviceable": false, "sha512": "" }
              }
            }
            """);

        var deps = new DependencyAssets(main);

        Assert.Equal(real, deps.Resolve("Lib"));
        Assert.Equal(new[] { ("Lib", real) }, deps.RuntimeSpecific().ToArray());
        Assert.Null(deps.Resolve("Unknown"));
    }

    [Fact]
    public void A_folder_without_runtimes_has_nothing_to_replace() => Assert.Empty(new DependencyAssets(Write("App.dll")).RuntimeSpecific());
}

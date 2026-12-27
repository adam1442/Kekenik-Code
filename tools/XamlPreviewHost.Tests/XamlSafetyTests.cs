using XamlPreviewHost.Rendering;
using Xunit;

namespace XamlPreviewHost.Tests;

public class XamlSafetyTests
{
    private const string Ns = "xmlns=\"http://schemas.microsoft.com/winfx/2006/xaml/presentation\" xmlns:x=\"http://schemas.microsoft.com/winfx/2006/xaml\" "
        + "xmlns:mc=\"http://schemas.openxmlformats.org/markup-compatibility/2006\" xmlns:d=\"http://schemas.microsoft.com/expression/blend/2008\" "
        + "xmlns:sys=\"clr-namespace:System;assembly=mscorlib\" xmlns:diag=\"clr-namespace:System.Diagnostics;assembly=System\" "
        + "xmlns:io=\"clr-namespace:System.IO;assembly=System.IO.FileSystem\" xmlns:evil=\"clr-namespace:Evil;assembly=Evil\" xmlns:local=\"clr-namespace:App\"";

    private static RestrictedPlan Plan(string body)
    {
        string xaml = "<Grid " + Ns + "><Grid.Resources><Style/>" + body + "</Grid.Resources></Grid>"; // a sibling, so the property element stays
        return XamlSafety.Analyze(XmlScanner.Scan(xaml), xaml);
    }

    private static string[] Removed(RestrictedPlan p) => p.Removed.Keys.Select(n => n.Name).ToArray();
    private static string[] Attrs(RestrictedPlan p) => p.Attrs.Select(a => a.Name).ToArray();

    private static string Enum(string attrs = "MethodName=\"GetValues\" ObjectType=\"{x:Type sys:Enum}\"", string parameters = "<x:Type TypeName=\"Visibility\"/>") =>
        "<ObjectDataProvider x:Key=\"k\" " + attrs + "><ObjectDataProvider.MethodParameters>" + parameters + "</ObjectDataProvider.MethodParameters></ObjectDataProvider>";

    [Fact]
    public void Enum_values_provider_is_allowed()
    {
        foreach (var xaml in new[]
        {
            Enum(),
            Enum(parameters: "<!-- c --><x:Type TypeName=\"sys:DayOfWeek\"/>"),
            Enum("MethodName=\"GetValues\" ObjectType=\"{x:Type TypeName=sys:Enum}\""),
        })
        {
            var p = Plan(xaml);
            Assert.Single(p.Allowed);
            Assert.Empty(p.Removed);
            Assert.Empty(p.Attrs);
        }
    }

    [Theory]
    [InlineData("MethodName=\"Start\" ObjectType=\"{x:Type sys:Enum}\"", "<x:Type TypeName=\"Visibility\"/>")]
    [InlineData("MethodName=\"GetValues\" ObjectType=\"{x:Type diag:Process}\"", "<x:Type TypeName=\"Visibility\"/>")]
    [InlineData("MethodName=\"GetValues\" ObjectType=\"{x:Type local:Enum}\"", "<x:Type TypeName=\"Visibility\"/>")]
    [InlineData("MethodName=\"GetValues\" ObjectType=\"{x:Type sys:Enum}\"", "<sys:String>calc</sys:String>")]
    [InlineData("MethodName=\"GetValues\" ObjectType=\"{x:Type sys:Enum}\"", "<x:Type TypeName=\"Visibility\"/><x:Type TypeName=\"Visibility\"/>")]
    [InlineData("MethodName=\"GetValues\" ObjectType=\"{x:Type sys:Enum}\"", "<x:Type TypeName=\"local:Colour\"/>")]
    [InlineData("MethodName=\"GetValues\" ObjectType=\"{x:Type sys:Enum}\" d:MethodName=\"Start\"", "<x:Type TypeName=\"Visibility\"/>")]
    [InlineData("MethodName=\"GetValues\" ObjectType=\"{x:Type sys:Enum}\" ObjectInstance=\"{x:Null}\"", "<x:Type TypeName=\"Visibility\"/>")]
    public void Other_object_data_providers_stay_denied(string attrs, string parameters) => Assert.Empty(Plan(Enum(attrs, parameters)).Allowed);

    [Fact]
    public void Inline_xml_is_allowed_and_a_source_is_not()
    {
        const string data = "<x:XData><Books xmlns=\"\"><Book Title=\"{x:Static evil:A.B}\"/></Books></x:XData>";
        var ok = Plan("<XmlDataProvider x:Key=\"k\" XPath=\"Books\">" + data + "</XmlDataProvider>");
        Assert.Single(ok.Allowed);
        Assert.Empty(ok.Removed);
        Assert.Empty(ok.Attrs); // data is not inspected
        Assert.Empty(Plan("<XmlDataProvider Source=\"http://evil/x.xml\">" + data + "</XmlDataProvider>").Allowed);
        Assert.Empty(Plan("<XmlDataProvider Source=\"data.xml\"/>").Allowed);
        Assert.Empty(Plan("<XmlDataProvider><XmlDataProvider.Source>http://evil/x.xml</XmlDataProvider.Source></XmlDataProvider>").Allowed);
    }

    [Theory]
    [InlineData("<sys:String x:Key=\"k\" x:FactoryMethod=\"sys:Environment.GetCommandLineArgs\"/>", "sys:String")]
    [InlineData("<sys:String x:Key=\"k\"><x:Arguments><sys:Char>a</sys:Char></x:Arguments></sys:String>", "sys:String")]
    [InlineData("<sys:String x:Key=\"k\"><x:FactoryMethod>Copy</x:FactoryMethod></sys:String>", "sys:String")]
    public void Factory_methods_and_arguments_remove_the_object(string xaml, string name)
    {
        var p = Plan(xaml);
        Assert.Equal(new[] { name }, Removed(p));
        Assert.All(p.Removed.Values, v => Assert.Contains("x:FactoryMethod", v.Reason));
    }

    [Fact]
    public void Directives_on_the_root_are_stripped_alone()
    {
        const string xaml = "<Grid xmlns:x=\"http://schemas.microsoft.com/winfx/2006/xaml\" x:FactoryMethod=\"M\"><x:Arguments/></Grid>";
        var p = XamlSafety.Analyze(XmlScanner.Scan(xaml), xaml);
        Assert.Equal(new[] { "x:FactoryMethod" }, Attrs(p));
        Assert.Equal(new[] { "x:Arguments" }, Removed(p));
    }

    [Theory]
    [InlineData("Text=\"{x:Static evil:Secrets.Value}\"")]
    [InlineData("Text=\"{x:Static local:Vm.Instance}\"")]
    [InlineData("Text=\"{Binding Source={x:Static Member=diag:Process.Current}}\"")]
    [InlineData("Text=\"{x:Static e\\vil:Secrets.Value}\"")]
    [InlineData("Tag=\"{x:Type io:File}\"")]
    [InlineData("Tag=\"{Binding Path=(evil:A.B)}\"")]
    [InlineData("Tag=\"{ObjectDataProvider MethodName=Start}\"")]
    [InlineData("d:Text=\"{x:Static evil:Secrets.Value}\"")]
    public void Unsafe_references_are_removed(string attr) => Assert.Single(Plan("<TextBlock " + attr + "/>").Attrs);

    [Fact]
    public void A_design_instance_of_a_project_type_is_dropped_without_a_warning()
    {
        var p = Plan("<TextBlock d:DataContext=\"{d:DesignInstance Type=local:Vm}\"/>");
        Assert.Equal(new[] { "d:DataContext" }, Attrs(p));
        Assert.Empty(p.Warnings);
    }

    [Theory]
    [InlineData("Foreground=\"{x:Static SystemColors.ControlTextBrush}\"")]
    [InlineData("Foreground=\"{DynamicResource {x:Static SystemColors.ControlTextBrushKey}}\"")]
    [InlineData("Width=\"{x:Static SystemParameters.PrimaryScreenWidth}\"")]
    [InlineData("Text=\"{x:Static sys:String.Empty}\"")]
    [InlineData("Text=\"evil:not a reference\"")]
    [InlineData("Text=\"{}{x:Static evil:A.B}\"")]
    public void Common_uses_are_kept(string attr)
    {
        var p = Plan("<TextBlock " + attr + "/>");
        Assert.Empty(p.Attrs);
        Assert.Empty(p.Removed);
    }

    [Fact]
    public void Element_forms_of_x_static_are_checked()
    {
        Assert.Equal(new[] { "x:Static" }, Removed(Plan("<x:Static x:Key=\"k\" Member=\"evil:A.B\"/>")));
        Assert.Equal(new[] { "x:Static" }, Removed(Plan("<x:Static x:Key=\"k\">evil:A.B</x:Static>")));
        Assert.Equal(new[] { "x:Array" }, Removed(Plan("<x:Array x:Key=\"k\" Type=\"evil:A\"/>")));
        Assert.Empty(Plan("<x:Static x:Key=\"k\" Member=\"SystemColors.ControlBrush\"/>").Removed);
        // an emptied property element goes too, but the key is still taken from the object
        var p = Plan("<Style x:Key=\"s\"><Setter><Setter.Value><x:Static Member=\"evil:A.B\"/></Setter.Value></Setter></Style>");
        Assert.Equal(new[] { "Setter.Value" }, Removed(p));
    }

    [Theory]
    [InlineData("<Style TargetType=\"{x:Type TypeName=evil:A}\"/>", "Style")]
    [InlineData("<DataTemplate DataType=\"{x:Type local:Vm}\"/>", "DataTemplate")]
    [InlineData("<Style><Style.TargetType>evil:A</Style.TargetType></Style>", "Style")]
    [InlineData("<x:Type x:Key=\"k\">evil:A</x:Type>", "x:Type")]
    public void Other_spellings_of_a_type_reference_are_caught(string xaml, string removed) => Assert.Equal(new[] { removed }, Removed(Plan(xaml)));

    [Fact]
    public void Compatibility_switches_cannot_smuggle_content()
    {
        var p = Plan("<mc:AlternateContent><mc:Choice Requires=\"x\"><ObjectDataProvider/></mc:Choice></mc:AlternateContent><StackPanel mc:ProcessContent=\"d:W\"/>");
        Assert.Equal(new[] { "mc:AlternateContent" }, Removed(p));
        Assert.Equal(new[] { "mc:ProcessContent" }, Attrs(p));
    }

    [Theory]
    [InlineData("clr-namespace:System;assembly=mscorlib", true)]
    [InlineData("clr-namespace:System;assembly=System.Runtime", true)]
    [InlineData("clr-namespace:System.ComponentModel;assembly=WindowsBase", true)]
    [InlineData("clr-namespace:System.Diagnostics;assembly=System", false)] // forwards to Process
    [InlineData("clr-namespace:System.IO;assembly=mscorlib", false)]
    [InlineData("clr-namespace:System;assembly=Evil", false)]
    [InlineData("clr-namespace:System;assembly=Evil;assembly=mscorlib", false)]
    [InlineData("clr-namespace:System;assembly=mscorlib, Version=4.0.0.0", false)]
    [InlineData("clr-namespace:App", false)]
    public void Only_safe_framework_assemblies_may_be_named(string uri, bool safe) => Assert.Equal(safe, XamlSafety.IsSafeClr(uri));

    [Fact]
    public void Only_framework_names_are_loadable()
    {
        Assert.True(XamlSafety.IsSafeAssembly("PresentationCore"));
        Assert.False(XamlSafety.IsSafeAssembly("System.Diagnostics.Process"));
        Assert.False(XamlSafety.IsSafeAssembly("Evil"));
    }
}

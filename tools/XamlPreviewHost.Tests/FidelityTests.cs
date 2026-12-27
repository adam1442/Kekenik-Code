using XamlPreviewHost.Rendering;
using Xunit;

namespace XamlPreviewHost.Tests;

public class FidelityTests
{
    [Theory]
    [InlineData("TargetType", "Window", "kkpw:PreviewWindow")]
    [InlineData("TargetType", "{x:Type Window}", "{x:Type kkpw:PreviewWindow}")]
    [InlineData("AncestorType", "Window", "kkpw:PreviewWindow")]
    [InlineData("Width", "{Binding Tag, RelativeSource={RelativeSource AncestorType=Window}}", "{Binding Tag, RelativeSource={RelativeSource AncestorType=kkpw:PreviewWindow}}")]
    [InlineData("Width", "{Binding RelativeSource={RelativeSource Mode=FindAncestor, AncestorType={x:Type TypeName=Window}}, Path=Tag}", "{Binding RelativeSource={RelativeSource Mode=FindAncestor, AncestorType={x:Type TypeName=kkpw:PreviewWindow}}, Path=Tag}")]
    [InlineData("BasedOn", "{StaticResource {x:Type Window}}", "{StaticResource {x:Type kkpw:PreviewWindow}}")]
    [InlineData("Text", "Window", "Window")]
    [InlineData("TargetType", "{x:Type local:Window}", "{x:Type local:Window}")]
    [InlineData("TargetType", "{x:Type WindowChrome}", "{x:Type WindowChrome}")]
    public void References_to_the_window_type_point_at_the_stand_in(string name, string value, string expected) =>
        Assert.Equal(expected, WindowRewriter.Value(name, value));

    [Fact]
    public void A_loaded_storyboard_is_reported_with_its_element_and_property()
    {
        var w = LoadedAnimations.Warnings(XmlScanner.Scan(
            "<Grid><Border Opacity=\"0\"><Border.Triggers><EventTrigger RoutedEvent=\"FrameworkElement.Loaded\"><BeginStoryboard><Storyboard>" +
            "<DoubleAnimation Storyboard.TargetProperty=\"Opacity\"/></Storyboard></BeginStoryboard></EventTrigger></Border.Triggers></Border></Grid>"));
        Assert.Contains("<Border> animates Opacity", Assert.Single(w));
    }

    [Fact]
    public void Other_triggers_are_not_reported() => Assert.Empty(LoadedAnimations.Warnings(XmlScanner.Scan(
        "<Grid><Grid.Triggers><EventTrigger RoutedEvent=\"MouseEnter\"><BeginStoryboard/></EventTrigger><EventTrigger RoutedEvent=\"Loaded\"/></Grid.Triggers></Grid>")));

    private static (DesignPlan Plan, XNode Node) Plan(string xaml)
    {
        var n = XmlScanner.Scan(xaml)[0];
        return (DesignPlan.For(n, a => a.Name.StartsWith("d:") ? a.Name[2..] : null, p => p != "DesignWidth"), n);
    }

    [Fact]
    public void A_design_attribute_replaces_the_real_one()
    {
        var (p, n) = Plan("<Border Visibility=\"Collapsed\" d:Visibility=\"Visible\" d:DesignWidth=\"10\"/>");
        Assert.Equal(n.Attr("d:Visibility"), Assert.Single(p.Promoted));
        Assert.Equal(n.Attr("Visibility"), Assert.Single(p.Replaced));
        Assert.False(p.ReplacesContent);
    }

    [Fact]
    public void Design_text_replaces_content_and_property_elements()
    {
        var (p, n) = Plan("<TextBlock d:Text=\"a\">real<TextBlock.Text>x</TextBlock.Text></TextBlock>");
        Assert.True(p.ReplacesContent);
        Assert.Equal(n.Children[0], Assert.Single(p.ReplacedElements));
    }

    [Theory]
    [InlineData("<ListBox ItemsSource=\"{Binding A}\" d:ItemsSource=\"{d:SampleData ItemCount=3}\"/>")]
    [InlineData("<Grid DataContext=\"{Binding A}\" d:DataContext=\"{d:DesignInstance Type=l:Vm}\"/>")]
    public void Values_only_a_designer_can_evaluate_keep_the_real_attribute(string xaml)
    {
        var (p, _) = Plan(xaml);
        Assert.Empty(p.Promoted);
        Assert.Empty(p.Replaced);
    }
}

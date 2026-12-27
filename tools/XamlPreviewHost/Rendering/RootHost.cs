using System.Windows;
using System.Windows.Controls;
using System.Windows.Data;
using System.Windows.Documents;
using System.Windows.Media;

namespace XamlPreviewHost.Rendering;

internal sealed class RenderFailure : Exception
{
    public RenderFailure(string kind, string message) : base(message) => Kind = kind;
    public string Kind { get; }
}

/// <summary>The element that is measured, arranged and captured, plus what must be released afterwards.</summary>
internal sealed class HostRoot : IDisposable
{
    public Border Outer = null!;
    public string RootType = "";
    /// <summary>Layout size in DIPs from the document itself (null = measure the content).</summary>
    public double? W;
    public double? H;
    public ResourceDictionary? Private;
    /// <summary>The stand-in of a root Window.</summary>
    public PreviewWindow? Window;
    public Action? Cleanup;

    public void Dispose()
    {
        try { Cleanup?.Invoke(); } catch { /* best effort */ }
        try { Private?.MergedDictionaries.Clear(); } catch { /* best effort */ }
        try { Outer.Child = null; } catch { /* best effort */ }
    }
}

/// <summary>
/// Hosts whatever XamlReader returned in a sized Border. A root Window arrives as a <see cref="PreviewWindow"/> and is
/// hosted as it is. A project class derived from Window is never shown: its Content is moved into the host
/// (Window.Resources, NameScope, DataContext, Background, fonts, FlowDirection, Language and Padding are carried over).
/// </summary>
internal static class RootHost
{
    private const double DefaultWindowWidth = 800;
    private const double DefaultWindowHeight = 450;

    public static HostRoot Create(object root, ResourceDictionary priv, PreprocessResult pre, Brush galleryForeground, List<string> warnings)
    {
        var outer = new Border { Resources = priv };
        var host = new HostRoot { Outer = outer, Private = priv, RootType = root.GetType().Name };

        switch (root)
        {
            case PreviewWindow pw:
            {
                outer.Child = pw; // implicit styles and DynamicResource now resolve from the host's resources
                host.Window = pw;
                host.RootType = "Window";
                outer.SetBinding(Border.BackgroundProperty, new Binding { Source = pw, Path = new PropertyPath(Control.BackgroundProperty), TargetNullValue = SystemColors.WindowBrush });
                // A template of the project lays out Padding itself (or ignores it, like Window's own).
                if (DependencyPropertyHelper.GetValueSource(pw, Control.TemplateProperty).BaseValueSource is BaseValueSource.Default or BaseValueSource.DefaultStyle)
                    outer.SetBinding(Border.PaddingProperty, new Binding { Source = pw, Path = new PropertyPath(Control.PaddingProperty) });
                bool autoW = pw.SizeToContent is SizeToContent.Width or SizeToContent.WidthAndHeight;
                bool autoH = pw.SizeToContent is SizeToContent.Height or SizeToContent.WidthAndHeight;
                host.W = autoW ? null : Dim(pw.Width) ?? pre.DesignWidth ?? DefaultWindowWidth;
                host.H = autoH ? null : Dim(pw.Height) ?? pre.DesignHeight ?? DefaultWindowHeight;
                // What a real window ignores or does with its frame: the host owns size and position.
                pw.Width = double.NaN;
                pw.Height = double.NaN;
                pw.Margin = new Thickness(0);
                pw.HorizontalAlignment = HorizontalAlignment.Stretch;
                pw.VerticalAlignment = VerticalAlignment.Stretch;
                pw.Visibility = Visibility.Visible;
                if (!pw.AllowsTransparency) pw.Opacity = 1;
                break;
            }
            case Window w:
            {
                object? content = w.Content;
                w.Content = null;
                outer.Child = new ContentPresenter { Content = content, Resources = w.Resources };
                outer.Background = w.Background ?? SystemColors.WindowBrush;
                CopyInherited(outer, w);
                CarryReferences(w, outer, Control.BackgroundProperty, Control.ForegroundProperty);
                KeepNameScope(w, (ContentPresenter)outer.Child);
                outer.Padding = w.Padding;
                bool autoW = w.SizeToContent is SizeToContent.Width or SizeToContent.WidthAndHeight;
                bool autoH = w.SizeToContent is SizeToContent.Height or SizeToContent.WidthAndHeight;
                host.W = autoW ? null : Dim(w.Width) ?? pre.DesignWidth ?? DefaultWindowWidth;
                host.H = autoH ? null : Dim(w.Height) ?? pre.DesignHeight ?? DefaultWindowHeight;
                host.Cleanup = () =>
                {
                    try { w.Close(); } catch { /* never shown */ }
                };
                break;
            }
            case Page p:
            {
                object? content = p.Content;
                p.Content = null;
                outer.Child = new ContentPresenter { Content = content, Resources = p.Resources };
                outer.Background = p.Background;
                CopyInherited(outer, p);
                CarryReferences(p, outer, Page.BackgroundProperty, Page.ForegroundProperty);
                KeepNameScope(p, (ContentPresenter)outer.Child);
                host.W = Dim(OfWindow(() => p.WindowWidth)) ?? Dim(p.Width) ?? pre.DesignWidth;
                host.H = Dim(OfWindow(() => p.WindowHeight)) ?? Dim(p.Height) ?? pre.DesignHeight;
                break;
            }
            case ResourceDictionary rd:
            {
                outer.Child = ResourceGallery.Build(rd, galleryForeground);
                host.W = pre.DesignWidth ?? 480;
                break;
            }
            case DataTemplate dt:
            {
                outer.Child = new ContentPresenter { ContentTemplate = dt, Content = new object() };
                host.W = pre.DesignWidth;
                host.H = pre.DesignHeight;
                warnings.Add("DataTemplate roots are rendered with an empty data object (bindings show nothing).");
                break;
            }
            case FrameworkElement fe:
            {
                outer.Child = fe;
                host.W = double.IsNaN(fe.Width) ? pre.DesignWidth : null;
                host.H = double.IsNaN(fe.Height) ? pre.DesignHeight : null;
                break;
            }
            default:
                throw new RenderFailure("unsupported",
                    "A root element of type '" + root.GetType().Name + "' cannot be previewed. " +
                    "Supported roots: Window, Page, UserControl, any control/panel, ResourceDictionary, DataTemplate, Application (its resources).");
        }
        return host;
    }

    /// <summary>Page.WindowWidth/Height throw unless the page is inside a window.</summary>
    private static double OfWindow(Func<double> read)
    {
        try { return read(); }
        catch (InvalidOperationException) { return double.NaN; }
    }

    private static double? Dim(double v) => double.IsNaN(v) || double.IsInfinity(v) || v <= 0 ? null : v;

    private static void CarryReferences(FrameworkElement from, Border to, DependencyProperty background, DependencyProperty foreground)
    {
        PreviewWindow.CarryResourceReference(from, background, to, Border.BackgroundProperty);
        PreviewWindow.CarryResourceReference(from, foreground, to, TextElement.ForegroundProperty);
    }

    /// <summary>ElementName and x:Reference look names up in the root's scope, which the moved content leaves behind.</summary>
    private static void KeepNameScope(FrameworkElement from, FrameworkElement to)
    {
        if (NameScope.GetNameScope(from) is { } names) NameScope.SetNameScope(to, names);
    }

    private static void CopyInherited(Border target, FrameworkElement source)
    {
        TextElement.SetFontFamily(target, TextElement.GetFontFamily(source));
        TextElement.SetFontSize(target, TextElement.GetFontSize(source));
        TextElement.SetFontWeight(target, TextElement.GetFontWeight(source));
        TextElement.SetFontStyle(target, TextElement.GetFontStyle(source));
        TextElement.SetFontStretch(target, TextElement.GetFontStretch(source));
        var fg = TextElement.GetForeground(source);
        if (fg != null) TextElement.SetForeground(target, fg);
        target.FlowDirection = source.FlowDirection;
        target.Language = source.Language;
        if (source.ReadLocalValue(FrameworkElement.DataContextProperty) != DependencyProperty.UnsetValue)
            target.DataContext = source.DataContext;
    }
}

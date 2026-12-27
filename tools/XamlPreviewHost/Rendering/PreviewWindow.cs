using System.ComponentModel;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Shell;

namespace XamlPreviewHost.Rendering;

/// <summary>
/// Takes the place of a root <c>&lt;Window&gt;</c>: a Window can never be a child, so bindings, resources and styles that
/// expect it as an ancestor would break. The preprocessor renames the root element (and type references) to this control,
/// which is part of the rendered tree. The Window-only properties are plain storage (Window's own callbacks need a Window).
/// </summary>
public sealed class PreviewWindow : ContentControl
{
    private static DependencyProperty Reg<T>(string name, T value) =>
        DependencyProperty.Register(name, typeof(T), typeof(PreviewWindow), new PropertyMetadata(value));

    public static readonly DependencyProperty TitleProperty = Reg("Title", "");
    public static readonly DependencyProperty IconProperty = Reg<ImageSource?>("Icon", null);
    public static readonly DependencyProperty WindowStyleProperty = Reg("WindowStyle", WindowStyle.SingleBorderWindow);
    public static readonly DependencyProperty ResizeModeProperty = Reg("ResizeMode", ResizeMode.CanResize);
    public static readonly DependencyProperty WindowStateProperty = Reg("WindowState", WindowState.Normal);
    public static readonly DependencyProperty WindowStartupLocationProperty = Reg("WindowStartupLocation", WindowStartupLocation.Manual);
    public static readonly DependencyProperty SizeToContentProperty = Reg("SizeToContent", SizeToContent.Manual);
    public static readonly DependencyProperty ShowInTaskbarProperty = Reg("ShowInTaskbar", true);
    public static readonly DependencyProperty ShowActivatedProperty = Reg("ShowActivated", true);
    public static readonly DependencyProperty TopmostProperty = Reg("Topmost", false);
    public static readonly DependencyProperty AllowsTransparencyProperty = Reg("AllowsTransparency", false);
    public static readonly DependencyProperty LeftProperty = Reg("Left", double.NaN);
    public static readonly DependencyProperty TopProperty = Reg("Top", double.NaN);
    public static readonly DependencyProperty TaskbarItemInfoProperty = Reg<TaskbarItemInfo?>("TaskbarItemInfo", null);

    public PreviewWindow()
    {
        // The theme template of ContentControl would not stretch the content the way a Window does.
        HorizontalContentAlignment = HorizontalAlignment.Stretch;
        VerticalContentAlignment = VerticalAlignment.Stretch;
        Focusable = false;
    }

    public string Title { get => (string)GetValue(TitleProperty); set => SetValue(TitleProperty, value); }
    public ImageSource? Icon { get => (ImageSource?)GetValue(IconProperty); set => SetValue(IconProperty, value); }
    public WindowStyle WindowStyle { get => (WindowStyle)GetValue(WindowStyleProperty); set => SetValue(WindowStyleProperty, value); }
    public ResizeMode ResizeMode { get => (ResizeMode)GetValue(ResizeModeProperty); set => SetValue(ResizeModeProperty, value); }
    public WindowState WindowState { get => (WindowState)GetValue(WindowStateProperty); set => SetValue(WindowStateProperty, value); }
    public WindowStartupLocation WindowStartupLocation { get => (WindowStartupLocation)GetValue(WindowStartupLocationProperty); set => SetValue(WindowStartupLocationProperty, value); }
    public SizeToContent SizeToContent { get => (SizeToContent)GetValue(SizeToContentProperty); set => SetValue(SizeToContentProperty, value); }
    public bool ShowInTaskbar { get => (bool)GetValue(ShowInTaskbarProperty); set => SetValue(ShowInTaskbarProperty, value); }
    public bool ShowActivated { get => (bool)GetValue(ShowActivatedProperty); set => SetValue(ShowActivatedProperty, value); }
    public bool Topmost { get => (bool)GetValue(TopmostProperty); set => SetValue(TopmostProperty, value); }
    public bool AllowsTransparency { get => (bool)GetValue(AllowsTransparencyProperty); set => SetValue(AllowsTransparencyProperty, value); }
    [TypeConverter(typeof(LengthConverter))]
    public double Left { get => (double)GetValue(LeftProperty); set => SetValue(LeftProperty, value); }
    [TypeConverter(typeof(LengthConverter))]
    public double Top { get => (double)GetValue(TopProperty); set => SetValue(TopProperty, value); }
    public TaskbarItemInfo? TaskbarItemInfo { get => (TaskbarItemInfo?)GetValue(TaskbarItemInfoProperty); set => SetValue(TaskbarItemInfoProperty, value); }

    /// <summary>
    /// A Window style from a compiled dictionary (Fluent) cannot be rewritten as text: copy its appearance setters into a
    /// lowest-precedence style for the stand-in. Its template cannot be moved to another type, so nothing that relies on
    /// it (OverridesDefaultStyle!) may be copied.
    /// </summary>
    internal static void BridgeCompiledStyle(ResourceDictionary priv)
    {
        if (priv.Contains(typeof(PreviewWindow)) || priv[typeof(Window)] is not Style source) return;
        var copy = new Style(typeof(PreviewWindow));
        var seen = new HashSet<DependencyProperty>();
        for (Style? s = source; s != null; s = s.BasedOn)
            foreach (var setter in s.Setters.OfType<Setter>())
            {
                if (setter.Property == null || !Appearance.Contains(setter.Property) || !seen.Add(setter.Property)) continue;
                // Fluent leaves the window transparent for the Windows backdrop; without it the theme's own window brush is meant.
                bool backdrop = setter.Property == BackgroundProperty && setter.Value is SolidColorBrush { Color.A: 0 } && priv.Contains("WindowBackground");
                copy.Setters.Add(backdrop ? new Setter(BackgroundProperty, new DynamicResourceExtension("WindowBackground")) : setter);
            }
        priv.MergedDictionaries.Insert(0, new ResourceDictionary { { typeof(PreviewWindow), copy } });
    }

    private static HashSet<DependencyProperty> Appearance => new()
    {
        BackgroundProperty, ForegroundProperty, FontFamilyProperty, FontSizeProperty, FontWeightProperty,
        SnapsToDevicePixelsProperty, UseLayoutRoundingProperty,
    };

    /// <summary>A DynamicResource of an element that stays outside the tree, repeated on the element that is inside.</summary>
    internal static void CarryResourceReference(FrameworkElement from, DependencyProperty source, FrameworkElement to, DependencyProperty target)
    {
        object local = from.ReadLocalValue(source);
        if (local == DependencyProperty.UnsetValue || local.GetType().Name != "ResourceReferenceExpression") return;
        var converter = TypeDescriptor.GetConverter(local);
        if (converter.CanConvertTo(typeof(MarkupExtension)) && converter.ConvertTo(local, typeof(MarkupExtension)) is DynamicResourceExtension d)
            to.SetResourceReference(target, d.ResourceKey);
    }
}

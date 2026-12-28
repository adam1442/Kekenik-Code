# Color Preview

Shows a color box before color literals and color calls in C# and XAML. Click the box to open the picker.

* Channel order follows the API: `FromArgb` (alpha first), MAUI `FromRgba` (alpha last), float colors (MAUI/Unity), `0xAARRGGBB`, `#AARRGGBB` in XAML, `#RRGGBBAA` in Unity and `FromRgba`.
* `StaticResource` / `DynamicResource` (and `FindResource("Key")` in C#) show the resolved color. These boxes are read-only: change the color at its definition.
* Variables, expressions and bindings have no box, because their value is only known at run time.

Enable or disable it in **Settings ▸ Plugins**. Per-language switches: `xaml.colors.enabled`, `xaml.colors.csharp`.

/** Deterministic synthetic C# / XAML project for the index benchmark. */
export interface Synth { path: string; text: string }

function cs(i: number, methods: number): string {
  let s = `using System;\nusing System.Collections.Generic;\nusing System.Threading.Tasks;\n\nnamespace App.Module${i % 40}\n{\n    public partial class Item${i}ViewModel : ViewModelBase\n    {\n        private readonly IService${i % 17} _service;\n`;
  for (let p = 0; p < 8; p++) s += `        private string _name${p}_${i};\n        public string Name${p}_${i}\n        {\n            get => _name${p}_${i};\n            set => SetProperty(ref _name${p}_${i}, value);\n        }\n`;
  s += `        public RelayCommand Save${i}Command { get; }\n`;
  for (let m = 0; m < methods; m++)
    s += `\n        public async Task<int> Compute${m}_${i}(IList<string> items, string key${i})\n        {\n            if (items == null) throw new ArgumentNullException(nameof(items));\n            var total = ${m};\n            foreach (var item in items)\n            {\n                if (item.Length > ${i % 13}) total += item.Length * ${m + 1}; // value ${i}_${m}\n            }\n            await _service.StoreAsync(key${i}, total, "entry-${i}-${m}");\n            return total;\n        }\n`;
  return s + '    }\n}\n';
}

function xaml(i: number): string {
  let s = `<UserControl x:Class="App.Module${i % 40}.Item${i}View"\n  xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"\n  xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">\n  <Grid>\n`;
  for (let r = 0; r < 20; r++) s += `    <TextBox x:Name="Box${r}" Margin="4" Text="{Binding Name${r % 8}_${i}, UpdateSourceTrigger=PropertyChanged}" />\n`;
  return s + `    <Button Command="{Binding Save${i}Command}" Content="Save" />\n  </Grid>\n</UserControl>\n`;
}

/** 3/4 C#, 1/4 XAML; one C# file in 200 is big (~200 k characters). */
export function synthProject(count: number): Synth[] {
  const out: Synth[] = [];
  for (let i = 0; i < count; i++) {
    const dir = `/p/src/d${Math.floor(i / 50)}`;
    if (i % 4 === 3) out.push({ path: `${dir}/Item${i}View.xaml`, text: xaml(i) });
    else out.push({ path: `${dir}/Item${i}ViewModel.cs`, text: cs(i, i % 200 === 1 ? 450 : 6) });
  }
  return out;
}

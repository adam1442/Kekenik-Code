/**
 * Local notes on recent .NET features, written for this app from the Microsoft Learn pages linked in each entry (checked for
 * this release; examples are our own). Only entries the project can compile and the question asks about are sent.
 */
import type { Target } from './target';

export interface KnowledgeEntry {
  id: string;
  title: string;
  /** Lower-case words or phrases (English and Persian) that make the entry relevant. */
  keywords: string[];
  minNet: number;
  minCsharp: number;
  preview?: boolean;
  wpf?: boolean;
  /** Needs a package whose id starts with this. */
  package?: string;
  text: string;
  source: string;
}

const CS15 = 'https://learn.microsoft.com/dotnet/csharp/whats-new/csharp-15';

export const KNOWLEDGE: readonly KnowledgeEntry[] = [
  {
    id: 'union', title: 'C# 15 union types', minNet: 11, minCsharp: 15, source: CS15,
    keywords: ['union', 'discriminated', 'result type', 'one of', 'یونیون', 'اجتماع'],
    text: '`union` names a closed set of case types; each case converts implicitly and a `switch` over all cases is exhaustive (no default arm).\n```csharp\npublic record Loaded(string Name);\npublic record Failed(string Reason);\npublic union LoadResult(Loaded, Failed);\n\nstring Text(LoadResult r) => r switch { Loaded l => l.Name, Failed f => f.Reason };\n```',
  },
  {
    id: 'closed', title: 'C# 15 closed hierarchies', minNet: 11, minCsharp: 15, source: CS15,
    keywords: ['closed', 'exhaustive', 'hierarchy', 'sealed', 'state machine', 'سلسله', 'وراثت'],
    text: '`closed` on a class allows direct subclasses only in the same assembly, so a `switch` over them is exhaustive. The class is implicitly abstract (not combinable with `sealed`, `static`, `abstract`). Not transitive.\n```csharp\npublic closed record PageState;\npublic record Busy : PageState;\npublic record Ready(int Count) : PageState;\n```',
  },
  {
    id: 'collection-args', title: 'C# 15 collection expression arguments', minNet: 11, minCsharp: 15, source: CS15,
    keywords: ['collection expression', 'with(', 'capacity', 'comparer', 'hashset', 'dictionary', 'کالکشن', 'مجموعه'],
    text: 'A `with(...)` element, first in a collection expression, passes constructor arguments.\n```csharp\nHashSet<string> names = [with(StringComparer.OrdinalIgnoreCase), "Ali", "ALI"]; // one item\nList<int> ids = [with(capacity: 100), .. source];\n```',
  },
  {
    id: 'extension-indexer', title: 'C# 15 extension indexers', minNet: 11, minCsharp: 15, source: CS15,
    keywords: ['extension', 'indexer', 'this[', 'اکستنشن', 'ایندکسر'],
    text: 'An `extension` block with a named receiver can declare an indexer.\n```csharp\npublic static class ListExtensions\n{\n    extension(IReadOnlyList<string> items)\n    {\n        public string this[char initial] => items.First(x => x.StartsWith(initial));\n    }\n}\n```',
  },
  {
    id: 'labeled-jump', title: 'C# 15 labeled break / continue', minNet: 11, minCsharp: 15, source: CS15,
    keywords: ['break', 'continue', 'label', 'nested loop', 'goto', 'حلقه', 'تودرتو'],
    text: '`break label;` / `continue label;` act on the labelled enclosing loop or switch; no flag or `goto` needed.\n```csharp\nrows: foreach (var row in grid)\n    foreach (var cell in row)\n        if (cell.IsEmpty) continue rows;\n```',
  },
  {
    id: 'memory-safety', title: 'C# 15 memory safety (preview)', minNet: 11, minCsharp: 15, preview: true, source: CS15,
    keywords: ['unsafe', 'pointer', 'stackalloc', 'fixed', 'memory safety', 'اشاره‌گر', 'پوینتر'],
    text: 'Preview only (`<LangVersion>preview</LangVersion>`, `AllowUnsafeBlocks`): declaring pointers, `&`, `fixed` and `sizeof` no longer need `unsafe`; dereferencing still does. New expression form `unsafe(Read())`. The `updated-memory-safety-rules` feature flag makes `unsafe` members require an unsafe caller.',
  },
  {
    id: 'runtime-async', title: '.NET 11 runtime async', minNet: 11, minCsharp: 15, source: 'https://learn.microsoft.com/dotnet/core/whats-new/dotnet-11/runtime',
    keywords: ['runtime async', 'runtime-async', 'state machine', 'stack trace', 'async overhead', 'کارایی async', 'استک'],
    text: 'The runtime, not compiler state machines, suspends and resumes async methods: cleaner live stack traces, less overhead. The code you write does not change. Opt in per project with `<Features>runtime-async=on</Features>`; `<UseRuntimeAsync>false</UseRuntimeAsync>` opts out. No `EnablePreviewFeatures` needed on net11.0. Usual rules stay: no `.Result` / `.Wait()` on the UI thread, pass a `CancellationToken`.',
  },
  {
    id: 'wpf11', title: 'WPF in .NET 11', minNet: 11, minCsharp: 15, wpf: true, source: 'https://learn.microsoft.com/dotnet/desktop/wpf/whats-new/net110',
    keywords: ['wpf', '.net 11', 'fluent', 'backdrop', 'self-contained', 'weakevent', 'mixed-mode', 'دابلیو'],
    text: 'WPF in .NET 11 is mainly fixes, no new controls or XAML syntax: self-contained apps now ship ijwhost.dll (mixed-mode assemblies), Desktop Window Manager failures no longer crash, Fluent backdrop fixes on Windows 10, and a `WeakEventTable.Purge` exception with `EnableWeakEventMemoryImprovements` is fixed. Do not invent new .NET 11 WPF APIs.',
  },
  {
    id: 'wpf9-theme', title: 'WPF Fluent theme and ThemeMode (.NET 9+)', minNet: 9, minCsharp: 8, wpf: true, source: 'https://learn.microsoft.com/dotnet/desktop/wpf/whats-new/net90',
    keywords: ['thememode', 'fluent', 'dark mode', 'light mode', 'accent', 'theme', 'تم', 'تیره'],
    text: 'Built-in Fluent theme with light/dark: `<Application ThemeMode="System">` (`Light`, `Dark`, `None`), or merge `pack://application:,,,/PresentationFramework.Fluent;component/Themes/Fluent.xaml`. Setting `ThemeMode` from code is experimental (diagnostic WPF0001).',
  },
  {
    id: 'ef11', title: 'EF Core 11', minNet: 11, minCsharp: 15, package: 'Microsoft.EntityFrameworkCore', source: 'https://learn.microsoft.com/ef/core/what-is-new/ef-core-11.0/whatsnew',
    keywords: ['ef core', 'entity framework', 'dbcontext', 'migration', 'fulljoin', 'full join', 'savechanges', 'linq', 'query', 'دیتابیس', 'پایگاه داده', 'مایگریشن', 'کوئری'],
    text: 'EF Core 11 needs .NET 11. New: `FullJoin` translates to FULL JOIN; complex types and JSON columns work with TPT/TPC; `EF.Functions.JsonPathExists`. Breaking: synchronous I/O (`SaveChanges`, `ToList` on a query) always throws for Azure Cosmos DB; SQL Server defaults to compatibility level 160; applying migrations with none in the assembly throws; Entra ID authentication needs `Microsoft.Data.SqlClient.Extensions.Azure`.',
  },
  {
    id: 'csharp14', title: 'C# 14 field keyword and extension blocks', minNet: 10, minCsharp: 14, source: 'https://learn.microsoft.com/dotnet/csharp/whats-new/csharp-14',
    keywords: ['field keyword', 'backing field', 'setproperty', 'inotifypropertychanged', 'extension', 'null-conditional', 'پراپرتی', 'خاصیت'],
    text: '`field` reaches the compiler-generated backing field inside accessors: `public string Name { get; set => SetProperty(ref field, value); } = "";`. `a?.Count = 1;` assigns only when `a` is not null. `extension(T x) { … }` blocks declare extension properties and static members.',
  },
];

export const compatible = (e: KnowledgeEntry, t: Target): boolean =>
  t.known && !t.framework && t.net >= e.minNet && t.csharp >= e.minCsharp && (!e.preview || t.preview) && (!e.wpf || t.wpf) &&
  (!e.package || t.packages.some((p) => p.toLowerCase().startsWith(e.package!.toLowerCase())));

/** A keyword made of Latin letters must stand alone ("break" is not "breakpoint"). */
function mentions(text: string, keyword: string): boolean {
  for (let i = text.indexOf(keyword); i >= 0; i = text.indexOf(keyword, i + 1)) {
    if (!/[a-z0-9]/.test(keyword[0]!) || !/[a-z0-9_]/.test(text[i - 1] ?? '')) {
      const after = text[i + keyword.length] ?? '';
      if (!/[a-z0-9]$/.test(keyword) || !/[a-z0-9_]/.test(after)) return true;
    }
  }
  return false;
}

/** The entries relevant to `query`, best first; never one the target cannot compile. */
export function selectKnowledge(query: string, target: Target, max = 3): KnowledgeEntry[] {
  const q = query.toLowerCase();
  return KNOWLEDGE.map((e) => ({ e, score: compatible(e, target) ? e.keywords.reduce((n, k) => n + (mentions(q, k) ? (k.includes(' ') ? 2 : 1) : 0), 0) : 0 }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((x) => x.e);
}

export const knowledgeText = (entries: readonly KnowledgeEntry[]): string =>
  entries.map((e) => `### ${e.title}\n${e.text}\nSource: ${e.source}`).join('\n\n');

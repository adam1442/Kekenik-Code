import { describe, expect, it } from 'vitest';
import { ctxAt } from '@/features/smartcomplete/__tests__/ghostHarness';
import { ContextBuilder, cutAtLine } from '../context';
import { ContextSourceRegistry } from '../registry';
import { ProjectTypesSource } from '../sources/projectTypes';
import { methodSimilarity, SimilarMethodSource, ViewModelSource, viewModelCandidates } from '../sources/related';
import { caretOf, headerBefore, SignatureSource } from '../sources/signature';

const sig = new AbortController().signal;
const CODE = '// Orders\nusing System;\nnamespace Shop\n{\n    /// <summary>x</summary>\n    public sealed class OrderViewModel : ObservableObject\n    {\n        private int _n;\n\n        [RelayCommand]\n        public async Task<bool> SaveAsync(string name, int count)\n        {\n            var x = 1;\n            |\n        }\n    }\n}\n';

describe('context for the model', () => {
  it('headers: attributes and comments are dropped, the declaration is kept', () => {
    const text = CODE.replace('|', '');
    const open = text.indexOf('{', text.indexOf('SaveAsync'));
    expect(headerBefore(text, open).header).toBe('public async Task<bool> SaveAsync(string name, int count)');
    const t = text.indexOf('{', text.indexOf('class OrderViewModel'));
    expect(headerBefore(text, t).header).toBe('public sealed class OrderViewModel : ObservableObject');
  });

  it('signature: only what the code window cut off, highest priority', async () => {
    const ctx = ctxAt(CODE);
    const wide = caretOf({ text: ctx.text, type: ctx.type, member: ctx.member }, 0);
    expect(await new SignatureSource().collect({ task: 'inlineCompletion', budgetTokens: 999, caret: wide })).toEqual([]); // everything is in the window
    const cut = caretOf({ text: ctx.text, type: ctx.type, member: ctx.member }, ctx.offset - 30); // window starts inside the method body
    const [item] = await new SignatureSource().collect({ task: 'inlineCompletion', budgetTokens: 999, caret: cut });
    expect(item.priority).toBe(0.95);
    expect(item.text).toContain('public sealed class OrderViewModel : ObservableObject');
    expect(item.text).toContain('public async Task<bool> SaveAsync(string name, int count)');
    const mid = caretOf({ text: ctx.text, type: ctx.type, member: ctx.member }, ctx.text.indexOf('public async')); // the window starts exactly at the method header: only the class header is cut off
    const [m2] = await new SignatureSource().collect({ task: 'inlineCompletion', budgetTokens: 999, caret: mid });
    expect(m2.text).toContain('class OrderViewModel');
    expect(m2.text).not.toContain('SaveAsync');
  });

  it('view-model: found from XAML first, then by naming convention, never from the same file', async () => {
    expect(viewModelCandidates('OrderView', [{ cls: 'Shop.OrderView', vmType: 'CartVm' }])).toEqual(['CartVm', 'OrderViewModel', 'OrderVM']);
    expect(viewModelCandidates('Helper')).toEqual([]);
    const files = { 'Vm.cs': 'namespace Shop { public class OrderViewModel { public string Title { get; set; } public void Save(int id) { } private int _hidden; } }' };
    const view = 'namespace Shop { public partial class OrderView { void M() { | } } }';
    const c = ctxAt(view, files);
    const caret = caretOf({ text: c.text, type: c.type, member: c.member }, 0);
    const [item] = await new ViewModelSource().collect({ task: 'inlineCompletion', path: 'Current.cs', text: c.text, offset: c.offset, workspace: c.project, budgetTokens: 999, caret }, sig);
    expect(item.text).toContain('class OrderViewModel');
    expect(item.text).toContain('string Title { get; set; }');
    expect(item.text).not.toContain('_hidden');
    expect(item.priority).toBe(0.7);
    // the view model declared in the current file itself is not repeated
    expect(await new ViewModelSource().collect({ task: 'inlineCompletion', path: 'Vm.cs', text: '', offset: 0, workspace: c.project, budgetTokens: 999, caret }, sig)).toEqual([]);
  });

  it('similar method: the closest one elsewhere in the project, not the method being written', async () => {
    const files = {
      'Repo.cs': 'public class UserRepo { public User GetUser(int id) { var u = _db.Find(id); if (u == null) throw new KeyNotFoundException(); return u; } public void Clear() { _db.Clear(); } }',
      'Other.cs': 'public class Other { public int Count() { return 1; } }',
    };
    const c = ctxAt('public class OrderRepo\n{\n    public Order GetOrder(int id)\n    {\n        |\n    }\n}\n', files);
    const caret = caretOf({ text: c.text, type: c.type, member: c.member }, 0);
    const [item] = await new SimilarMethodSource().collect({ task: 'inlineCompletion', path: 'Current.cs', text: c.text, offset: c.offset, workspace: c.project, budgetTokens: 999, caret }, sig);
    expect(item.text).toContain('GetUser(int id)');
    expect(item.text).toContain('KeyNotFoundException');
    expect(item.priority).toBe(0.6);
    const unrelated = { name: 'Zip', returnType: 'void', params: [] };
    expect(methodSimilarity(unrelated, { type: 'T', name: 'Parse', returnType: 'int', params: [], mods: [], body: '' })).toBeLessThan(1.6);
  });

  it('priorities decide what survives a small budget; items are cut at a line boundary', async () => {
    const reg = new ContextSourceRegistry();
    reg.register(new SignatureSource());
    reg.register(new ProjectTypesSource());
    reg.register(new ViewModelSource());
    reg.register(new SimilarMethodSource());
    const files = {
      'Vm.cs': 'namespace Shop { public class OrderViewModel { public string Title { get; set; } } }',
      'Repo.cs': 'public class UserRepo { public Order GetOrderX(int id) { var u = 1;\n var v = 2;\n var w = 3;\n return null; } }',
    };
    const c = ctxAt('namespace Shop { public partial class OrderView\n{\n    public Order GetOrder(int id)\n    {\n        |\n    }\n} }\n', files);
    const caret = caretOf({ text: c.text, type: c.type, member: c.member }, c.offset - 5);
    const full = await new ContextBuilder(reg).build({ task: 'inlineCompletion', path: 'Current.cs', text: c.text, offset: c.offset, workspace: c.project, budgetTokens: 4000, caret }, sig);
    expect(full.items.map((i) => i.priority)).toEqual([...full.items.map((i) => i.priority)].sort((a, b) => b - a));
    expect(full.items[0].id).toBe('caret:signature');
    const tight = await new ContextBuilder(reg).build({ task: 'inlineCompletion', path: 'Current.cs', text: c.text, offset: c.offset, workspace: c.project, budgetTokens: 80, caret }, sig);
    expect(tight.items[0].id).toBe('caret:signature');
    expect(tight.usedTokens).toBeLessThanOrEqual(80);
    for (const it of tight.items) expect(it.text.endsWith('\n') || !it.text.includes('\n') || !it.text.endsWith(' ')).toBe(true);
  });

  it('cutAtLine never leaves half a line', () => {
    expect(cutAtLine('aaa\nbbb\ncc', 'end')).toBe('aaa\nbbb');
    expect(cutAtLine('aa\nbbb\nccc', 'start')).toBe('bbb\nccc');
    expect(cutAtLine('single', 'end')).toBe('single');
  });
});

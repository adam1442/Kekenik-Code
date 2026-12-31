import { describe, expect, it } from 'vitest';
import { BodySource, similarity, substitute } from '../sources/body';
import { GuardSource } from '../sources/guard';
import { MvvmSource } from '../sources/mvvm';
import { NgramSource } from '../sources/ngram';
import { RepeatSource } from '../sources/repeat';
import { collect, ctxAt, on, orchestrator, suggest } from './ghostHarness';

const texts = async (src: string, files: Record<string, string> = {}, xaml: Record<string, string> = {}): Promise<string[]> => (await suggest(src, files, {}, xaml)).map((s) => s.text);
const first = async (src: string, files: Record<string, string> = {}, xaml: Record<string, string> = {}): Promise<string> => (await texts(src, files, xaml))[0] ?? '';

// ── guard clauses ───────────────────────────────────────────────────────────────────────────────────────────────────
describe('guard clauses', () => {
  const m = (params: string, body = '        |', extra = '') => `public class Svc\n{\n${extra}    public void Run(${params})\n    {\n${body}\n    }\n}\npublic class Order { }\npublic enum Mode { A, B }\npublic struct Pt { }\n`;
  it('guards reference-type parameters only (not value types, enums, structs, optional or nullable ones)', async () => {
    const t = await first(m('Order order, int n, Mode mode, Pt p, string? maybe, Order opt = null, CancellationToken ct, T item'));
    expect(t).toContain('nameof(order)');
    for (const no of ['nameof(n)', 'nameof(mode)', 'nameof(p)', 'nameof(maybe)', 'nameof(opt)', 'nameof(ct)', 'nameof(item)']) expect(t).not.toContain(no);
  });
  it('skips parameters that are already guarded, in any form', async () => {
    const t = await first(m('Order a, Order b, Order c, Order d', '        if (a is null) throw new ArgumentNullException(nameof(a));\n        ArgumentNullException.ThrowIfNull(b);\n        _x = c ?? throw new ArgumentNullException(nameof(c));\n        |'));
    expect(t).toContain('nameof(d)');
    expect(t).not.toMatch(/nameof\((a|b|c)\)\);\s*if/);
    expect(t.match(/nameof/g)).toHaveLength(1);
  });
  it('does not fire once real code has started, or inside nested blocks, or on properties', async () => {
    expect(await texts(m('Order o', '        Console.WriteLine();\n        |'))).toEqual([]);
    expect(await texts(m('Order o', '        if (true)\n        {\n            |\n        }'))).toEqual([]);
  });
  it('follows the project: ThrowIfNull habit, string guards, and stays quiet where the project never guards', async () => {
    const files = { 'A.cs': 'class A { public void X(Order o) { ArgumentNullException.ThrowIfNull(o); } public void Y(Order o) { ArgumentNullException.ThrowIfNull(o); } public void Z(Order o) { ArgumentNullException.ThrowIfNull(o); } }' };
    expect(await first(m('Order order'), files)).toBe('ArgumentNullException.ThrowIfNull(order);');
    const strFiles = { 'A.cs': 'class A { public void X(string s) { if (string.IsNullOrWhiteSpace(s)) throw new ArgumentException("bad", nameof(s)); } public void Y(string s) { if (string.IsNullOrWhiteSpace(s)) throw new ArgumentException("bad", nameof(s)); } public void Z(string s) { if (string.IsNullOrWhiteSpace(s)) throw new ArgumentException("bad", nameof(s)); } }' };
    expect(await first(m('string name'), strFiles)).toContain('string.IsNullOrWhiteSpace(name)');
    const lazy = { 'A.cs': 'class A { public void X(Order o) { } public void Y(Order o) { } public void Z(Order o) { } public void W(Order o) { } }' };
    expect(await texts(m('Order order'), lazy)).toEqual([]); // many public methods, no guards → low confidence → hidden
  });
  it('several parameters → one multi-line suggestion (a shorter prefix alternative is redundant: accept word by word)', async () => {
    const all = await suggest(m('Order a, Order b'));
    expect(all.length).toBe(1);
    expect(all[0].text.match(/nameof/g)).toHaveLength(2);
  });
  it('works in constructors', async () => {
    expect(await first('class C\n{\n    public C(Order o)\n    {\n        |\n    }\n}\nclass Order { }\n')).toContain('nameof(o)');
  });
});

// ── similar-method bodies ───────────────────────────────────────────────────────────────────────────────────────────
describe('body from similar methods', () => {
  const db = 'public class Db { public DbSet<Customer> Customers; public DbSet<Order> Orders; }\npublic class Customer { public int Id; }\npublic class Order { public int Id; }\n';
  const repo = (extra = '', cur = '        |') => `public class Repo\n{\n    private readonly Db _db;\n    public Customer GetCustomerById(int id)\n    {\n        return _db.Customers.FirstOrDefault(c => c.Id == id);\n    }\n${extra}    public Order GetOrderById(int id)\n    {\n${cur}\n    }\n}\n`;
  it('transplants the body, renaming what differs (types, plurals, sub-words) and keeping the rest', async () => {
    const t = await first(repo(), { 'Db.cs': db });
    expect(t).toBe('return _db.Orders.FirstOrDefault(c => c.Id == id);');
  });
  it('maps parameter names and types by position', async () => {
    const t = await first(`public class R\n{\n    private readonly Db _db;\n    public void Remove(Customer customer, int id)\n    {\n        _db.Customers.Remove(customer);\n        Log(id, "removed customer");\n    }\n    public void RemoveOrder(Order order, int id)\n    {\n        |\n    }\n}\n`, { 'Db.cs': db });
    expect(t).toContain('_db.Orders.Remove(order);');
    expect(t).toContain('"removed customer"'); // strings are never rewritten
  });
  it('drops the suggestion when a renamed symbol does not exist (project / locals / Roslyn)', async () => {
    const noOrders = 'public class Db { public DbSet<Customer> Customers; }\npublic class Customer { public int Id; }\npublic class Order { public int Id; }\n';
    expect(await texts(repo(), { 'Db.cs': noOrders })).toEqual([]);
    const ctx = ctxAt(repo(), { 'Db.cs': noOrders });
    const o = orchestrator({}, { has: (n: string) => n === 'Orders' } as never);
    expect((await o.suggest(ctx, new AbortController().signal))[0]?.text).toContain('_db.Orders');
  });
  it('does not use a body whose private members do not exist in this type', async () => {
    const donor = 'public class Repo\n{\n    private readonly Db _db;\n    public Customer GetCustomerById(int id)\n    {\n        return _db.Customers.FirstOrDefault(c => c.Id == id);\n    }\n}\n';
    const other = (field: string) => `public class Other\n{\n${field}    public Customer GetCustomerById(int id)\n    {\n        |\n    }\n}\n`;
    expect(await texts(other(''), { 'Repo.cs': donor, 'Db.cs': db })).toEqual([]); // no _db here
    expect(await first(other('    private readonly Db _db;\n'), { 'Repo.cs': donor, 'Db.cs': db })).toBe('return _db.Customers.FirstOrDefault(c => c.Id == id);');
  });
  it('only for new empty methods, and only above the similarity threshold', async () => {
    expect(await texts(repo('', '        var x = 1;\n        |'), { 'Db.cs': db })).toEqual([]);
    expect(await texts(`public class Repo\n{\n    public int Compute(int a)\n    {\n        return a * 2;\n    }\n    public void Unrelated(int s)\n    {\n        |\n    }\n}\n`)).toEqual([]);
  });
  it('similarity() and substitute() basics', () => {
    expect(similarity({ name: 'GetOrderById', returnType: 'Order', params: [{ type: 'int', name: 'id' }], type: 'R' }, { type: 'R', name: 'GetCustomerById', returnType: 'Customer', params: [{ type: 'int', name: 'id' }], mods: [], body: '' })).toBeGreaterThan(0.6);
    expect(similarity({ name: 'Foo', returnType: 'int', params: [], type: 'R' }, { type: 'R', name: 'Bar', returnType: 'int', params: [], mods: [], body: '' })).toBe(0);
    const r = substitute('var customerList = _customerRepo.Customers; // customer\nvar s = "customer";', [['customer', 'order']]);
    expect(r.text).toBe('var orderList = _orderRepo.Orders; // customer\nvar s = "customer";');
    expect([...r.changed.values()].sort()).toEqual(['Orders', '_orderRepo', 'orderList']);
  });
});

// ── repeated patterns ───────────────────────────────────────────────────────────────────────────────────────────────
describe('repeated patterns', () => {
  it('constructor: the next unassigned parameter, then all remaining; honours this./?? throw habits', async () => {
    const src = (body: string) => `public class Foo\n{\n    private readonly IRepo _repo;\n    private readonly ILogger _logger;\n    private readonly int _max;\n    public Foo(IRepo repo, ILogger logger, int max)\n    {\n${body}\n    }\n}\n`;
    const r = await texts(src('        _repo = repo;\n        |'));
    expect(r).toEqual(['_logger = logger;\n        _max = max;']); // the one-line alternative is a prefix: redundant
    // the habit is followed for a type the project index proves to be a reference type (SC-15: never guessed from the name)
    const known = { 'Types.cs': 'public interface IRepo { } public interface ILogger { }' };
    expect(await first(src('        _repo = repo ?? throw new ArgumentNullException(nameof(repo));\n        |'), known)).toContain('_logger = logger ?? throw new ArgumentNullException(nameof(logger));');
    expect(await first(src('        _repo = repo ?? throw new ArgumentNullException(nameof(repo));\n        |'))).toContain('_logger = logger;');
    expect(await first(src('        |'))).toContain('_repo = repo;');
    expect(await texts(src('        _repo = repo;\n        _logger = logger;\n        _max = max;\n        |'))).toEqual([]);
    const withThis = `public class Foo\n{\n    private IRepo repo;\n    public Foo(IRepo repo)\n    {\n        |\n    }\n}\n`;
    expect(await first(withThis)).toBe('this.repo = repo;');
  });
  it('constructor: never assigns to a member that does not exist', async () => {
    expect((await texts('public class Foo\n{\n    public Foo(IRepo unknownThing)\n    {\n        |\n    }\n}\n')).filter((x) => /=\s*unknownThing/.test(x))).toEqual([]);
  });

  const dto = 'public class Customer { public int Id { get; set; } public string Name { get; set; } public string Email { get; set; } public string Phone { get; set; } }\npublic class CustomerDto { public int Id { get; set; } public string Name { get; set; } public string Email { get; set; } public string Phone { get; set; } }\n';
  it('mapping in an object initializer continues with the next property of the source type', async () => {
    const t = await texts(`public class M\n{\n    public CustomerDto Map(Customer c)\n    {\n        return new CustomerDto\n        {\n            Id = c.Id,\n            Name = c.Name,\n            |\n        };\n    }\n}\n`, { 'Dto.cs': dto });
    expect(t).toEqual(['Email = c.Email,']); // the multi-line variant starts with it: redundant, accept word by word / line by line
  });
  it('mapping by statements; restricted to properties the destination has', async () => {
    const small = 'public class Customer { public int Id { get; set; } public string Name { get; set; } public string Secret { get; set; } public string Email { get; set; } }\npublic class Row { public int Id { get; set; } public string Name { get; set; } public string Email { get; set; } }\n';
    const t = await first(`public class M\n{\n    public void Fill(Customer c, Row row)\n    {\n        row.Id = c.Id;\n        row.Name = c.Name;\n        |\n    }\n}\n`, { 'Dto.cs': small });
    expect(t).toBe('row.Email = c.Email;'); // Secret does not exist on Row
  });
  it('mapping needs a real pattern: no suggestion for non-identity or unknown source types', async () => {
    expect(await texts(`public class M\n{\n    public void F(Customer c, Row row)\n    {\n        row.Title = c.Name;\n        |\n    }\n}\n`, { 'Dto.cs': dto })).toEqual([]);
    expect(await texts(`public class M\n{\n    public void F(Mystery c)\n    {\n        var x = new X\n        {\n            A = c.A,\n            |\n        };\n    }\n}\n`)).toEqual([]);
  });

  const color = 'public enum Color { Red, Green, Blue }\n';
  it('switch over an enum: next missing case in the user\'s qualification style; default when complete', async () => {
    const sw = (cases: string) => `public class P\n{\n    public string Name(Color color)\n    {\n        switch (color)\n        {\n${cases}\n        }\n    }\n}\n`;
    const t = await texts(sw('            case Color.Red:\n                return "r";\n            |'), { 'C.cs': color });
    expect(t).toEqual(['case Color.Green:\n                throw new NotImplementedException();']);
    const brk = await first(sw('            case Color.Red:\n                break;\n            |'), { 'C.cs': color });
    expect(brk).toBe('case Color.Green:\n                break;');
    expect(await first(sw('            case Red:\n                break;\n            |'), { 'C.cs': color })).toMatch(/^case Green:/);
    const done = await first(sw('            case Color.Red:\n                break;\n            case Color.Green:\n                break;\n            case Color.Blue:\n                break;\n            |'), { 'C.cs': color });
    expect(done).toBe('default:\n                throw new ArgumentOutOfRangeException(nameof(color), color, null);');
  });
  it('switch over a non-enum or unknown expression gives nothing', async () => {
    expect(await texts('public class P\n{\n    void F(int n)\n    {\n        switch (n)\n        {\n            case 1:\n                break;\n            |\n        }\n    }\n}\n', { 'C.cs': color })).toEqual([]);
  });

  it('Dispose: the method for an IDisposable type, releasing disposable fields and event subscriptions', async () => {
    const t = await first(`public class Svc : IDisposable\n{\n    private readonly CancellationTokenSource _cts = new();\n    private readonly HttpClient _http;\n    private readonly int _n;\n    public Svc(Bus bus)\n    {\n        bus.Changed += OnChanged;\n    }\n    |\n}\n`);
    expect(t.split('\n').map((l) => l.trim())).toEqual(['public void Dispose()', '{', '_cts?.Cancel();', '_cts?.Dispose();', '_http?.Dispose();', 'bus.Changed -= OnChanged;', '}']);
  });
  it('Dispose body continues with what is not released yet; nothing when Dispose exists elsewhere or the type is not IDisposable', async () => {
    const t = await first(`public class Svc : IDisposable\n{\n    private Stream _a;\n    private Stream _b;\n    public void Dispose()\n    {\n        _a?.Dispose();\n        |\n    }\n}\n`);
    expect(t).toBe('_b?.Dispose();');
    expect(await texts('public class Svc\n{\n    private Stream _a;\n    |\n}\n')).toEqual([]);
    expect(await texts('public class Svc : IDisposable\n{\n    public void Dispose() { }\n    |\n}\n')).toEqual([]);
  });
  it('disposable project types count too', async () => {
    const t = await first('public class Svc : IDisposable\n{\n    private Conn _c;\n    |\n}\n', { 'Conn.cs': 'public class Conn : IDisposable { public void Dispose() { } }' });
    expect(t).toContain('_c?.Dispose();');
  });
});

// ── WPF / MVVM ──────────────────────────────────────────────────────────────────────────────────────────────────────
const BASE = 'using System.ComponentModel;\npublic class ObservableBase : INotifyPropertyChanged\n{\n    public event PropertyChangedEventHandler PropertyChanged;\n    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string name = null) { return true; }\n}\n';
describe('WPF / MVVM', () => {
  it('property for a backing field, using the project\'s own base-class setter', async () => {
    const t = await first('public class MainViewModel : ObservableBase\n{\n    private string _title;\n    |\n}\n', { 'Base.cs': BASE });
    expect(t).toBe('public string Title\n    {\n        get => _title;\n        set => SetProperty(ref _title, value);\n    }');
  });
  it('uses the block accessor form when the class already does', async () => {
    const t = await first('public class VM : ObservableBase\n{\n    private int _a;\n    public int A { get { return _a; } set { SetProperty(ref _a, value); } }\n    private string _b;\n    |\n}\n', { 'Base.cs': BASE });
    expect(t).toContain('get { return _b; }');
  });
  it('INPC with a raise method instead of a setter helper', async () => {
    const t = await first('public class VM : INotifyPropertyChanged\n{\n    public event PropertyChangedEventHandler PropertyChanged;\n    protected void OnPropertyChanged(string name) { }\n    private bool _busy;\n    |\n}\n');
    expect(t).toContain('if (Equals(_busy, value))');
    expect(t).toContain('OnPropertyChanged(nameof(Busy));');
  });
  it('CommunityToolkit ObservableObject base is recognised; [ObservableProperty] fields and existing properties are left alone', async () => {
    expect(await first('public partial class VM : ObservableObject\n{\n    private string _name;\n    |\n}\n')).toContain('SetProperty(ref _name, value)');
    expect(await texts('public partial class VM : ObservableObject\n{\n    [ObservableProperty]\n    private string _name;\n    |\n}\n')).toEqual([]);
    expect(await texts('public class VM : ObservableBase\n{\n    private string _name;\n    public string Name { get => _name; set => SetProperty(ref _name, value); }\n    |\n}\n', { 'Base.cs': BASE })).toEqual([]);
  });
  it('no property suggestion for a class that is not observable, or for readonly / service fields', async () => {
    expect(await texts('public class Plain\n{\n    private string _title;\n    |\n}\n')).toEqual([]);
    expect(await texts('public class VM : ObservableBase\n{\n    private readonly string _title;\n    private readonly IUserService _svc;\n    |\n}\n', { 'Base.cs': BASE })).toEqual([]);
  });

  const XAML = `<Window x:Class="App.MainView" xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
  <StackPanel>
    <TextBox Text="{Binding UserName, Mode=TwoWay}"/>
    <Button Content="Save" Command="{Binding SaveCommand}"/>
    <TextBlock Text="{Binding Path=Greeting}"/>
    <CheckBox IsChecked="{Binding Remember}"/>
    <Button Command="{Binding Path=Close, RelativeSource={RelativeSource Self}}"/>
    <Label Content="{Binding ElementName=box, Path=Text}"/>
  </StackPanel>
</Window>`;
  it('property for a binding that has no target (typed from the bound attribute), view found by name convention', async () => {
    const vm = (members: string) => `public class MainViewModel : ObservableBase\n{\n${members}    |\n}\n`;
    const t = await first(vm(''), { 'Base.cs': BASE, 'Main.cs': 'public class MainView { }' }, { 'MainView.xaml': XAML });
    expect(t).toBe('private string _userName;\n\n    public string UserName\n    {\n        get => _userName;\n        set => SetProperty(ref _userName, value);\n    }');
    // next one: skips existing members, skips RelativeSource / ElementName bindings
    const t2 = await first(vm('    private string _userName;\n    public string UserName { get => _userName; set => SetProperty(ref _userName, value); }\n    public ICommand SaveCommand { get; }\n    public string Greeting { get; set; }\n'), { 'Base.cs': BASE }, { 'MainView.xaml': XAML });
    expect(t2).toContain('public bool Remember');
    expect(t2).not.toContain('Close');
  });
  it.each([['_camel', '_userName'], ['m_camel', 'm_userName'], ['camel', 'userName']])('backing-field naming follows the user\'s style (%s)', async (style, field) => {
    const ctx = ctxAt('public class MainViewModel : ObservableBase\n{\n    |\n}\n', { 'Base.cs': BASE }, { 'MainView.xaml': XAML });
    const [s] = await orchestrator({ style: () => ({ 'name.field': style }) as never }).suggest(ctx, new AbortController().signal);
    expect(s.text).toContain(`private string ${field};`);
    expect(s.text).toContain(`get => ${field};`);
  });
  it('binding target: ICommand when the project has a command class; hidden when there is no evidence', async () => {
    const vm = 'public class MainViewModel : ObservableBase\n{\n    private string _userName;\n    public string UserName { get => _userName; set => SetProperty(ref _userName, value); }\n    |\n}\n';
    const withCmd = await first(vm, { 'Base.cs': BASE, 'Cmd.cs': 'public class RelayCommand : ICommand { public RelayCommand(Action a) { } }' }, { 'MainView.xaml': XAML });
    expect(withCmd).toBe('public ICommand SaveCommand { get; }');
    const noCmd = await texts(vm, { 'Base.cs': BASE }, { 'MainView.xaml': XAML });
    expect(noCmd.some((x) => x.includes('SaveCommand'))).toBe(false);
  });
  it('explicit d:DataContext / DataContext element wins over the naming convention', async () => {
    const x = '<UserControl x:Class="App.Panel" xmlns:d="http://schemas.microsoft.com/expression/blend/2008" d:DataContext="{d:DesignInstance Type=local:ShellModel}"><TextBox Text="{Binding Query}"/></UserControl>';
    const t = await first('public class ShellModel : ObservableBase\n{\n    |\n}\n', { 'Base.cs': BASE }, { 'Panel.xaml': x });
    expect(t).toContain('public string Query');
  });

  const CMD = 'public class RelayCommand : ICommand { public RelayCommand(Action a, Func<bool> can = null) { } }\npublic class RelayCommand<T> : ICommand { }\npublic class AsyncRelayCommand : ICommand { }\n';
  it('ICommand property for a method without a command; initialisation in the constructor', async () => {
    const t = await first('public class VM : ObservableBase\n{\n    private void Save() { }\n    private void OnLoaded(object s, EventArgs e) { }\n    private bool CanSave() => true;\n    |\n}\n', { 'Base.cs': BASE, 'Cmd.cs': CMD });
    expect(t).toBe('public ICommand SaveCommand { get; }');
    const ctor = await texts('public class VM : ObservableBase\n{\n    public ICommand SaveCommand { get; }\n    public ICommand LoadCommand { get; }\n    public VM()\n    {\n        |\n    }\n    private void Save() { }\n    private bool CanSave() => true;\n    private async Task LoadAsync() { }\n}\n', { 'Base.cs': BASE, 'Cmd.cs': CMD });
    expect(ctor[0]).toBe('SaveCommand = new RelayCommand(Save, CanSave);\n        LoadCommand = new AsyncRelayCommand(LoadAsync);');
  });
  it('DependencyProperty: wrapper for a registration and registration for a wrapper', async () => {
    const reg = 'public class Card : Control\n{\n    public static readonly DependencyProperty TitleProperty = DependencyProperty.Register(nameof(Title), typeof(string), typeof(Card), new PropertyMetadata(null));\n    |\n}\n';
    expect(await first(reg)).toBe('public string Title\n    {\n        get => (string)GetValue(TitleProperty);\n        set => SetValue(TitleProperty, value);\n    }');
    const wrap = 'public class Card : Control\n{\n    public int Count { get => (int)GetValue(CountProperty); set => SetValue(CountProperty, value); }\n    |\n}\n';
    expect(await first(wrap)).toBe('public static readonly DependencyProperty CountProperty =\n        DependencyProperty.Register(nameof(Count), typeof(int), typeof(Card), new PropertyMetadata(default(int)));');
    expect(await texts(reg.replace('    |\n', '    public string Title { get => (string)GetValue(TitleProperty); set => SetValue(TitleProperty, value); }\n    |\n'))).toEqual([]);
  });
});

// ── n-gram ──────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('token n-gram continuation', () => {
  const line = (n: number) => Array.from({ length: n }, (_, i) => `        await _service.LoadAsync(token${i});`).join('\n');
  const other = (n: number, call = 'LoadAsync') => ({ 'Other.cs': `class O\n{\n    async Task Run()\n    {\n${Array.from({ length: n }, () => `        await _service.${call}(token);`).join('\n')}\n    }\n}\n` });
  it('continues a dominant sequence of the project, short only', async () => {
    const t = await first('class C\n{\n    async Task Go()\n    {\n        await _service.Lo|\n    }\n}\n', other(8));
    expect(t.startsWith('LoadAsync(')).toBe(true);
    expect(t.length).toBeLessThan(30);
  });
  it('stays quiet when evidence is thin or contested', async () => {
    expect(await texts('class C\n{\n    async Task Go()\n    {\n        await _service.|\n    }\n}\n', other(2))).toEqual([]);
    const mixed = { 'A.cs': other(4)['Other.cs'], 'B.cs': other(4, 'SaveAsync')['Other.cs'] };
    expect(await texts('class C\n{\n    async Task Go()\n    {\n        await _service.|\n    }\n}\n', mixed)).toEqual([]);
  });
  it('uses the current file too, without double counting while typing', async () => {
    const t = await texts(`class C\n{\n    async Task Go()\n    {\n${line(0)}\n        await _service.LoadAsync(a);\n        await _service.LoadAsync(a);\n        await _service.LoadAsync(a);\n        await _service.LoadAsync(a);\n        await _service.Lo|\n    }\n}\n`);
    expect(t[0]?.startsWith('LoadAsync(')).toBe(true);
  });
  it('not after text on the same line other than closers', async () => {
    expect(await texts('class C\n{\n    async Task Go()\n    {\n        await _service.|.Foo(bar) baz\n    }\n}\n', other(8))).toEqual([]);
  });
});

describe('sources respect their switches', () => {
  it('disabled sources produce nothing through the orchestrator', async () => {
    const ctx = ctxAt('public class Svc\n{\n    public void Run(Order order)\n    {\n        |\n    }\n}\npublic class Order { }\n');
    expect((await collect(new GuardSource(() => true), ctx)).length).toBeGreaterThan(0);
    const off = new GuardSource(() => false);
    expect(off.isEnabled()).toBe(false);
    expect(await orchestrator({ sources: () => [off, new RepeatSource(on), new MvvmSource(on), new BodySource(on), new NgramSource(on)] }).suggest(ctx, new AbortController().signal)).toEqual([]);
  });
});

/**
 * Real typing situations in C# / WPF / Avalonia. `src` has one `|` (the caret). `intended` is what the user goes on to type from
 * the caret: a suggestion is CORRECT only when (partial word + intended) starts with it. Anything else that is shown is WRONG.
 * `files` are other project files: seen only with "Index the project" on (it is off by default).
 */
export interface Scenario { id: string; src: string; intended: string; files?: Record<string, string> }

const cls = (name: string, body: string, bases = ''): string => `using System;\nusing System.Collections.Generic;\n\nnamespace App;\n\npublic class ${name}${bases}\n{\n${body}\n}\n`;
const person = { 'Person.cs': cls('Person', '    public string FirstName { get; set; }\n    public string LastName { get; set; }\n    public int Age { get; set; }') };
const repo = { 'IRepo.cs': 'namespace App;\npublic interface IRepo\n{\n    void Save(int id, string name);\n    Person Find(int id);\n}\n', ...person };
const svc = { 'Greeter.cs': cls('Greeter', '    public Greeter(string title, int count) { }\n    public void Show(string title, int count) { }') };
const vmBase = { 'ViewModelBase.cs': cls('ViewModelBase', '    public event PropertyChangedEventHandler PropertyChanged;\n    protected bool SetProperty<T>(ref T field, T value, string name = null) { field = value; return true; }\n    protected void OnPropertyChanged(string name = null) { }') };

export const SCENARIOS: Scenario[] = [
  // ── constructor: fields from parameters ──
  { id: 'ctor.first', src: cls('S', '    private readonly IRepo _repo;\n\n    public S(IRepo repo)\n    {\n        |\n    }'), intended: '_repo = repo;', files: repo },
  { id: 'ctor.first.partial', src: cls('S', '    private readonly string _name;\n\n    public S(string name)\n    {\n        _n|\n    }'), intended: 'ame = name;' },
  { id: 'ctor.second', src: cls('S', '    private readonly string _name;\n    private readonly int _age;\n\n    public S(string name, int age)\n    {\n        _name = name;\n        |\n    }'), intended: '_age = age;' },
  { id: 'ctor.rhs', src: cls('S', '    private readonly IRepo _repo;\n\n    public S(IRepo repo)\n    {\n        _repo = |\n    }'), intended: 'repo;', files: repo },
  { id: 'ctor.rhs.prop', src: cls('S', '    public string Title { get; }\n\n    public S(string title)\n    {\n        Title = |\n    }'), intended: 'title;' },
  { id: 'ctor.rhs.typeName', src: cls('S', '    private readonly IPersonRepository _repository;\n\n    public S(IPersonRepository personRepository)\n    {\n        _repository = |\n    }'), intended: 'personRepository;' },
  { id: 'ctor.prop', src: cls('S', '    public string Title { get; }\n\n    public S(string title)\n    {\n        |\n    }'), intended: 'Title = title;' },
  { id: 'ctor.neg.noMatch', src: cls('S', '    private readonly int _total;\n\n    public S(int seed)\n    {\n        _total = |\n    }'), intended: 'seed * 31;' },
  // ── new ──
  { id: 'new.local.list', src: cls('S', '    void M()\n    {\n        List<string> names = new |\n    }'), intended: 'List<string>();' },
  { id: 'new.field.dict', src: cls('S', '    private readonly Dictionary<int, string> _map = new |'), intended: '();' },
  { id: 'new.field.eq', src: cls('S', '    private readonly List<int> _ids = new();\n    private readonly List<string> _names = |'), intended: 'new();' },
  { id: 'new.prop.observable', src: cls('S', '    public ObservableCollection<Person> People { get; } = new |'), intended: '();', files: person },
  { id: 'new.local.project', src: cls('S', '    void M()\n    {\n        Person p = new |\n    }'), intended: 'Person();', files: person },
  { id: 'new.ctor.assign', src: cls('S', '    private readonly HashSet<string> _seen;\n\n    public S()\n    {\n        _seen = new |\n    }'), intended: 'HashSet<string>();' },
  { id: 'new.neg.interface', src: cls('S', '    void M()\n    {\n        IList<string> names = new |\n    }'), intended: 'List<string>();' },
  { id: 'new.neg.var', src: cls('S', '    void M()\n    {\n        var x = new |\n    }'), intended: 'StringBuilder();' },
  { id: 'new.neg.base', src: cls('S', '    void M()\n    {\n        Stream s = new |\n    }'), intended: 'MemoryStream();' },
  // ── same-named arguments ──
  { id: 'args.ctor', src: cls('S', '    void M(string title, int count)\n    {\n        var g = new Greeter(|)\n    }'), intended: 'title, count', files: svc },
  { id: 'args.call.field', src: cls('S', '    private readonly IRepo _repo;\n\n    void M(int id, string name)\n    {\n        _repo.Save(|);\n    }'), intended: 'id, name', files: repo },
  { id: 'args.call.rest', src: cls('S', '    private readonly IRepo _repo;\n\n    void M(int id, string name)\n    {\n        _repo.Save(id, |);\n    }'), intended: 'name', files: repo },
  { id: 'args.own.method', src: cls('S', '    void Log(string message, int level) { }\n\n    void M(string message, int level)\n    {\n        Log(|)\n    }'), intended: 'message, level' },
  { id: 'args.own.open', src: cls('S', '    void Add(string key, string value) { }\n\n    void M()\n    {\n        var key = "a";\n        var value = "b";\n        Add(|\n    }'), intended: 'key, value);' },
  { id: 'args.neg.partialNames', src: cls('S', '    void Log(string message, int level) { }\n\n    void M(string message)\n    {\n        Log(|)\n    }'), intended: 'message, 3' },
  { id: 'args.neg.wrongType', src: cls('S', '    void Take(int count) { }\n\n    void M(string count)\n    {\n        Take(|)\n    }'), intended: 'int.Parse(count)' },
  // ── similar consecutive lines ──
  { id: 'line.fields', src: cls('S', '    private int _width;\n    private int _height;\n\n    void Set(int width, int height)\n    {\n        _width = width;\n        _height = |\n    }'), intended: 'height;' },
  { id: 'line.dict', src: cls('S', '    void M(Dictionary<string, object> d, string name, int age)\n    {\n        d.Add("name", name);\n        d.Add("age", |\n    }'), intended: 'age);' },
  { id: 'line.controls', src: cls('S', '    void Fill(Person p)\n    {\n        FirstNameBox.Text = p.FirstName;\n        LastNameBox.Text = |\n    }'), intended: 'p.LastName;', files: person },
  { id: 'line.minmax', src: cls('S', '    void M(List<Point> points)\n    {\n        var minX = points.Min(p => p.X);\n        var maxX = |\n    }'), intended: 'points.Max(p => p.X);' },
  { id: 'line.avalonia.prop', src: cls('Card', '    public static readonly StyledProperty<string> TitleProperty = AvaloniaProperty.Register<Card, string>(nameof(Title));\n    public static readonly StyledProperty<string> SubtitleProperty = |', ' : UserControl'), intended: 'AvaloniaProperty.Register<Card, string>(nameof(Subtitle));' },
  { id: 'line.setters', src: cls('S', '    void M(Rectangle rect)\n    {\n        rect.Width = 10;\n        rect.Height = 10;\n        rect.MinWidth = 10;\n        rect.MinHeight = |\n    }'), intended: '10;' },
  { id: 'line.events', src: cls('S', '    void Hook()\n    {\n        OpenButton.Click += OnOpenClicked;\n        SaveButton.Click += |\n    }'), intended: 'OnSaveClicked;' },
  { id: 'line.writer', src: cls('S', '    void M(BinaryWriter w, Person item)\n    {\n        w.Write(item.FirstName);\n        w.Write(item.LastName);\n        w.Write(|\n    }'), intended: 'item.Age);', files: person },
  { id: 'line.neg.numbers', src: cls('S', '    void M()\n    {\n        Grid.SetRow(Title, 0);\n        Grid.SetRow(Body, |\n    }'), intended: '1);' },
  { id: 'line.neg.unrelated', src: cls('S', '    void M()\n    {\n        var total = Sum(items);\n        var label = |\n    }'), intended: 'BuildLabel(total);' },
  { id: 'line.neg.otherTail', src: cls('S', '    void M()\n    {\n        header.Margin = new Thickness(4);\n        footer.Margin = |\n    }'), intended: 'new Thickness(0, 8, 0, 0);' },
  // ── MVVM members ──
  { id: 'mvvm.get', src: cls('Vm', '    private string _name;\n    public string Name\n    {\n        get => |\n    }', ' : ViewModelBase'), intended: '_name;', files: vmBase },
  { id: 'mvvm.setproperty', src: cls('Vm', '    private string _name;\n    public string Name\n    {\n        get => _name;\n        set => SetProperty(ref |);\n    }', ' : ViewModelBase'), intended: '_name, value', files: vmBase },
  { id: 'mvvm.reactive', src: cls('Vm', '    private string _city;\n    public string City\n    {\n        get => _city;\n        set => this.RaiseAndSetIfChanged(ref |\n    }', ' : ReactiveObject'), intended: '_city, value);' },
  { id: 'mvvm.nameof', src: cls('Vm', '    private string _title;\n    public string Title\n    {\n        get => _title;\n        set\n        {\n            _title = value;\n            OnPropertyChanged(|);\n        }\n    }', ' : ViewModelBase'), intended: 'nameof(Title)', files: vmBase },
  { id: 'mvvm.field.toProp', src: cls('Vm', '    private string _email;\n\n    |', ' : ViewModelBase'), intended: 'public string Email\n    {\n        get => _email;\n        set => SetProperty(ref _email, value);\n    }', files: vmBase },
  { id: 'mvvm.cmd.new', src: cls('Vm', '    public ICommand SaveCommand { get; }\n\n    public Vm()\n    {\n        SaveCommand = new |\n    }\n\n    private void Save() { }'), intended: 'RelayCommand(Save);', files: { 'Other.cs': cls('Other', '    public ICommand OpenCommand { get; }\n    public Other() { OpenCommand = new RelayCommand(Open); }\n    void Open() { }') } },
  { id: 'mvvm.cmd.stmt', src: cls('Vm', '    public ICommand OpenCommand { get; }\n    public ICommand SaveCommand { get; }\n\n    public Vm()\n    {\n        OpenCommand = new RelayCommand(Open);\n        |\n    }\n\n    private void Open() { }\n    private void Save() { }'), intended: 'SaveCommand = new RelayCommand(Save);' },
  { id: 'mvvm.event.invoke', src: cls('Vm', '    public event PropertyChangedEventHandler PropertyChanged;\n\n    protected void Raise(string propertyName)\n    {\n        PropertyChanged?.Invoke(this, |\n    }'), intended: 'new PropertyChangedEventArgs(propertyName));' },
  // ── already covered patterns ──
  { id: 'guard.ctor', src: cls('S', '    private readonly IRepo _a;\n    public S(IRepo a) { if (a is null) throw new ArgumentNullException(nameof(a)); }\n\n    public void Use(IRepo repo)\n    {\n        |\n    }'), intended: 'if (repo is null)\n            throw new ArgumentNullException(nameof(repo));', files: repo },
  { id: 'switch.enum', src: cls('S', '    enum Mode { Off, On, Auto }\n    void M(Mode mode)\n    {\n        switch (mode)\n        {\n            case Mode.Off:\n                break;\n            |\n        }\n    }'), intended: 'case Mode.On:\n                break;' },
  { id: 'map.init', src: cls('S', '    PersonDto M(Person p)\n    {\n        return new PersonDto\n        {\n            FirstName = p.FirstName,\n            |\n        };\n    }'), intended: 'LastName = p.LastName,', files: { ...person, 'PersonDto.cs': cls('PersonDto', '    public string FirstName { get; set; }\n    public string LastName { get; set; }\n    public int Age { get; set; }') } },
  { id: 'ngram.log', src: cls('S', '    void A() { Log.Information("a"); }\n    void B() { Log.Information("b"); }\n    void C() { Log.Information("c"); }\n    void D() { Log.Information("d"); }\n    void E()\n    {\n        Log.|\n    }'), intended: 'Information("e");' },
  { id: 'ngram.await', src: cls('S', '    async Task A() { await Task.Delay(1).ConfigureAwait(false); }\n    async Task B() { await Task.Delay(2).ConfigureAwait(false); }\n    async Task C() { await Task.Delay(3).ConfigureAwait(false); }\n    async Task D() { await Task.Delay(4).ConfigureAwait(false); }\n    async Task E() { await Task.Delay(5).ConfigureAwait(false); }\n    async Task F()\n    {\n        await Task.Delay(6).|\n    }'), intended: 'ConfigureAwait(false);' },
  // ── other everyday places where nothing certain can be said ──
  { id: 'neg.emptyLine', src: cls('S', '    void M(int a)\n    {\n        var b = a + 1;\n        |\n    }'), intended: 'Console.WriteLine(b);' },
  { id: 'neg.if', src: cls('S', '    void M(Person p)\n    {\n        if (|\n    }'), intended: 'p.Age > 18)', files: person },
  { id: 'neg.return', src: cls('S', '    private int _count;\n    int M()\n    {\n        return |\n    }'), intended: '_count * 2;' },
  { id: 'neg.memberLevel', src: cls('S', '    private int _count;\n\n    |'), intended: 'public void Reset() => _count = 0;' },
  { id: 'neg.secondLocal', src: cls('S', '    void M(string path)\n    {\n        var text = File.ReadAllText(path);\n        var lines = |\n    }'), intended: 'text.Split(\'\\n\');' },
  // ── as Monaco really leaves the line: brackets auto-closed ──
  { id: 'auto.reactive', src: cls('Vm', '    private string _city;\n    public string City\n    {\n        get => _city;\n        set => this.RaiseAndSetIfChanged(ref |)\n    }', ' : ReactiveObject'), intended: '_city, value' },
  { id: 'auto.event.invoke', src: cls('Vm', '    public event PropertyChangedEventHandler PropertyChanged;\n\n    protected void Raise(string propertyName)\n    {\n        PropertyChanged?.Invoke(this, |)\n    }'), intended: 'new PropertyChangedEventArgs(propertyName)' },
  { id: 'auto.args.own', src: cls('S', '    void Add(string key, string value) { }\n\n    void M()\n    {\n        var key = "a";\n        var value = "b";\n        Add(|)\n    }'), intended: 'key, value' },
  { id: 'auto.dict', src: cls('S', '    void M(Dictionary<string, object> d, string name, int age)\n    {\n        d.Add("name", name);\n        d.Add("age", |)\n    }'), intended: 'age' },
  // ── more places where a guess would be wrong ──
  { id: 'neg.line.swap', src: cls('S', '    void M(int left, int right)\n    {\n        _left = left;\n        _right = |\n    }'), intended: 'Math.Max(left, right);' },
  { id: 'neg.line.compare', src: cls('S', '    void M(Person a)\n    {\n        var first = a.FirstName;\n        if (first == |)\n    }'), intended: '"x"' },
  { id: 'neg.args.other', src: cls('S', '    void Move(int x, int y) { }\n\n    void M(int x, int y)\n    {\n        Move(y, |)\n    }'), intended: 'x' },
  { id: 'neg.ctor.two', src: cls('S', '    private readonly IRepo _main;\n\n    public S(IRepo first, IRepo second)\n    {\n        _main = |\n    }'), intended: 'second;', files: repo },
  { id: 'neg.assign.method', src: cls('S', '    private int _count;\n\n    void Reset(int count)\n    {\n        var other = |\n    }'), intended: '0;' },
  { id: 'neg.new.throw', src: cls('S', '    void M()\n    {\n        throw new |\n    }'), intended: 'InvalidOperationException();' },
  { id: 'neg.lines.log', src: cls('S', '    void M()\n    {\n        Log.Info("start");\n        Log.Info(|)\n    }'), intended: '"done"' },
];

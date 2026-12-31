import { describe, expect, it } from 'vitest';
import { ALLMAN, COMPACT, KR, ctxAt, orchestrator } from './ghostHarness';

/** Every pattern category is generated in a neutral form and restyled for the file's own habits (braces, indent unit, null checks). */
const BASE = 'using System.ComponentModel;\npublic class ObservableBase : INotifyPropertyChanged\n{\n    public event PropertyChangedEventHandler PropertyChanged;\n    protected bool SetProperty<T>(ref T field, T value, [CallerMemberName] string name = null) { return true; }\n}\n';
type Case = [src: string, files: Record<string, string>];
const cases = (u: string): Record<string, Case> => ({
  mvvm: [`public class MainViewModel : ObservableBase\n{\n${u}private string _title;\n${u}|\n}\n`, { 'Base.cs': BASE }],
  dispose: [`public class R : IDisposable\n{\n${u}private readonly Stream _s;\n${u}|\n}\n`, {}],
  switchCase: [`public enum Mode { A, B, C }\npublic class X\n{\n${u}public int F(Mode m)\n${u}{\n${u}${u}switch (m)\n${u}${u}{\n${u}${u}${u}case Mode.A:\n${u}${u}${u}${u}return 1;\n${u}${u}${u}|\n${u}${u}}\n${u}}\n}\n`, {}],
  guard: [`public class X\n{\n${u}public void F(object o)\n${u}{\n${u}${u}|\n${u}}\n}\n`, {}],
  guardUser: [`public class X\n{\n${u}public void F(Order o)\n${u}{\n${u}${u}|\n${u}}\n}\npublic class Order { }\n`, {}],
  guardString: [`public class X\n{\n${u}public void F(object[] a)\n${u}{\n${u}${u}|\n${u}}\n}\n`, {}],
  ctorAssign: [`public class Foo\n{\n${u}private readonly IRepo _repo;\n${u}public Foo(IRepo repo)\n${u}{\n${u}${u}|\n${u}}\n}\n`, {}],
});
const STYLES = [
  { name: 'Allman, 4 spaces, `is null`', style: ALLMAN, unit: '    ', indent: 's4' },
  { name: 'K&R, 2 spaces, `== null`', style: KR, unit: '  ', indent: 's2' },
  { name: 'compact, tabs, one-line guards', style: COMPACT, unit: '\t', indent: 'tab' },
] as const;

async function text(src: string, files: Record<string, string>, s: (typeof STYLES)[number]): Promise<string> {
  const r = await orchestrator({ style: () => s.style }).suggest(ctxAt(src, files, {}, { styleIndent: s.indent }), new AbortController().signal);
  return r[0]?.text ?? '';
}

describe('three user styles across pattern categories', () => {
  it('MVVM property: brace placement and indent unit follow the file', async () => {
    const [a, k, c] = await Promise.all(STYLES.map((s) => text(...cases(s.unit).mvvm, s)));
    expect(a).toBe('public string Title\n    {\n        get => _title;\n        set => SetProperty(ref _title, value);\n    }');
    expect(k).toBe('public string Title {\n    get => _title;\n    set => SetProperty(ref _title, value);\n  }');
    expect(c).toBe('public string Title\n\t{\n\t\tget => _title;\n\t\tset => SetProperty(ref _title, value);\n\t}');
  });
  it('Dispose: declaration brace and body indent follow the file', async () => {
    const [a, k, c] = await Promise.all(STYLES.map((s) => text(...cases(s.unit).dispose, s)));
    expect(a).toBe('public void Dispose()\n    {\n        _s?.Dispose();\n    }');
    expect(k).toBe('public void Dispose() {\n    _s?.Dispose();\n  }');
    expect(c).toBe('public void Dispose()\n\t{\n\t\t_s?.Dispose();\n\t}');
  });
  it('switch over an enum: the next case is indented with the file\'s unit', async () => {
    const [a, k, c] = await Promise.all(STYLES.map((s) => text(...cases(s.unit).switchCase, s)));
    expect(a).toBe('case Mode.B:\n                throw new NotImplementedException();');
    expect(k).toBe('case Mode.B:\n        throw new NotImplementedException();');
    expect(c).toBe('case Mode.B:\n\t\t\t\tthrow new NotImplementedException();');
  });
  it('guard clause: null-check form and brace habit follow the file', async () => {
    const [a, k, c] = await Promise.all(STYLES.map((s) => text(...cases(s.unit).guard, s)));
    expect(a).toBe('if (o is null)\n        {\n            throw new ArgumentNullException(nameof(o));\n        }');
    expect(k).toBe('if (o == null) {\n      throw new ArgumentNullException(nameof(o));\n    }');
    expect(c).toBe('if (o == null) throw new ArgumentNullException(nameof(o));');
  });
  it('constructor assignment is style-neutral (no brace/indent decision) and identical in all three', async () => {
    const [a, k, c] = await Promise.all(STYLES.map((s) => text(...cases(s.unit).ctorAssign, s)));
    expect(new Set([a, k, c])).toEqual(new Set(['_repo = repo;']));
  });
});

// ── SC-10: the guard source's own `is null` is restyled to `== null` only when `==` cannot differ from it ───────────────
describe('SC-10: null-check form of generated guards needs proof', () => {
  it('a user type (the index does not record `operator ==`) keeps the neutral `is null` in every style', async () => {
    for (const s of STYLES) {
      const t = await text(...cases(s.unit).guardUser, s);
      expect(t).toContain('o is null');
      expect(t).not.toContain('== null');
    }
  });
  it('object and arrays have no custom ==: the style\'s `== null` is applied', async () => {
    expect(await text(...cases('  ').guard, STYLES[1])).toContain('o == null');
    expect(await text(...cases('  ').guardString, STYLES[1])).toContain('a == null');
  });
});


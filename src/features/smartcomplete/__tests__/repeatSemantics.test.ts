import { describe, expect, it } from 'vitest';
import { collect, ctxAt, on } from './ghostHarness';
import { RepeatSource } from '../sources/repeat';

const all = async (src: string, files: Record<string, string> = {}): Promise<string[]> => (await collect(new RepeatSource(on), ctxAt(src, files))).map((s) => s.text);

// ── SC-15: `?? throw` only for types that are known to be reference types ────────────────────────────────────────────
describe('SC-15 constructor continuation after a `?? throw` line', () => {
  const ctor = (type: string, name = 'value') =>
    `public class Foo\n{\n    private readonly IService _service;\n    private readonly ${type} _${name};\n    public Foo(IService service, ${type} ${name})\n    {\n        _service = service ?? throw new ArgumentNullException(nameof(service));\n        |\n    }\n}\n`;
  const lib = {
    'Service.cs': 'public interface IService { }',
    'Types.cs': 'public enum Mode { A } public struct Money { } public record struct Pair(int A, int B); public class Order { } public record Dto(int A); public delegate void Handler();',
  };

  it.each(['DateTime', 'Guid', 'TimeSpan', 'DateTimeOffset', 'Mode', 'Money', 'Pair', 'int', 'CancellationToken'])('plain assignment for the value type %s', async (type) => {
    expect((await all(ctor(type), lib))[0]).toBe('_value = value;');
  });

  it.each(['DateTime?', 'Guid?', 'Mode?', 'Money?', 'Order?', 'string?', 'Nullable<DateTime>'])('plain assignment for the nullable type %s', async (type) => {
    expect((await all(ctor(type), lib))[0]).toBe('_value = value;');
  });

  it.each(['Order', 'Dto', 'Handler', 'IService', 'string', 'object', 'int[]', 'List<int>', 'Dictionary<string, Order>', 'IEnumerable<Order>'])('keeps the project habit for the reference type %s', async (type) => {
    expect((await all(ctor(type), lib))[0]).toBe('_value = value ?? throw new ArgumentNullException(nameof(value));');
  });

  it('does not guess for a type nothing knows about', async () => {
    expect((await all(ctor('Mystery'), lib))[0]).toBe('_value = value;');
  });

  it('a name that is both a class and a struct in the project is treated as unknown', async () => {
    const t = (await all(ctor('Thing'), { ...lib, 'A.cs': 'namespace A { public class Thing { } }', 'B.cs': 'namespace B { public struct Thing { } }' }))[0];
    expect(t).toBe('_value = value;');
  });

  it('without a `?? throw` habit the assignment stays plain for everything', async () => {
    const src = ctor('Order').replace(' ?? throw new ArgumentNullException(nameof(service))', '');
    expect((await all(src, lib))[0]).toBe('_value = value;');
  });
});

// ── SC-14: Dispose() is only generated for resources that really have a synchronous Dispose ──────────────────────────
describe('SC-14 Dispose pattern for sync / async-only / both disposables', () => {
  const owner = (type: string, extra = '') => `public class Consumer : IDisposable\n{\n    private ${type} _resource;\n${extra}    public void Dispose()\n    {\n        |\n    }\n}\n`;
  const res: Record<string, string> = {
    'Res.cs': [
      'public class SyncRes : IDisposable { public void Dispose() { } }',
      'public class AsyncRes : IAsyncDisposable { public ValueTask DisposeAsync() => default; }',
      'public class BothRes : IDisposable, IAsyncDisposable { public void Dispose() { } public ValueTask DisposeAsync() => default; }',
      'public class BaseAsync : IAsyncDisposable { public ValueTask DisposeAsync() => default; }',
      'public class DerivedAsync : BaseAsync { }',
      'public class BaseSync : IDisposable { public void Dispose() { } }',
      'public class DerivedSync : BaseSync { }',
      'public interface IAsyncRes : IAsyncDisposable { }',
      'public interface ISyncRes : IDisposable { }',
      'public class ViaAsyncIface : IAsyncRes { public ValueTask DisposeAsync() => default; }',
      'public class ViaSyncIface : ISyncRes { public void Dispose() { } }',
      'public class MixedBase : BaseAsync, IDisposable { public void Dispose() { } }',
      'public class DerivedMixed : MixedBase { }',
    ].join('\n'),
  };

  it.each(['SyncRes', 'BothRes', 'DerivedSync', 'ViaSyncIface', 'MixedBase', 'DerivedMixed'])('suggests _resource?.Dispose(); for %s', async (type) => {
    expect(await all(owner(type), res)).toEqual(['_resource?.Dispose();']);
  });

  it.each(['AsyncRes', 'BaseAsync', 'DerivedAsync', 'ViaAsyncIface', 'IAsyncRes'])('stays silent for the async-only %s (no DisposeAsync-less Dispose call)', async (type) => {
    expect(await all(owner(type), res)).toEqual([]);
  });

  it('only the synchronously disposable fields are released when both kinds are present', async () => {
    const src = `public class Consumer : IDisposable\n{\n    private AsyncRes _a;\n    private SyncRes _s;\n    private DerivedAsync _d;\n    public void Dispose()\n    {\n        |\n    }\n}\n`;
    expect(await all(src, res)).toEqual(['_s?.Dispose();']);
  });

  it('the generated Dispose() method for an IDisposable type skips async-only fields', async () => {
    const src = `public class Consumer : IDisposable\n{\n    private AsyncRes _a;\n    private SyncRes _s;\n    |\n}\n`;
    const t = (await all(src, res))[0].split('\n').map((l) => l.trim());
    expect(t).toEqual(['public void Dispose()', '{', '_s?.Dispose();', '}']);
  });

  it('a cyclic hierarchy terminates', async () => {
    const cyc = { 'Cyc.cs': 'public class CycA : CycB { } public class CycB : CycA { }' };
    expect(await all(owner('CycA'), cyc)).toEqual([]);
  });
});

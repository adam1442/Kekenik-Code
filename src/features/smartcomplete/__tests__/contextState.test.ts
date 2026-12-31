import { describe, expect, it } from 'vitest';
import { tokenize } from '../csTokens';
import { buildContext } from '../ghost/context';
import { GhostOrchestrator } from '../ghost/orchestrator';
import { createGate } from '../ghost/gate';
import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';

const at = (src: string) => {
  const offset = src.indexOf('|');
  const text = src.replace('|', '');
  return buildContext({ path: 'A.cs', text, offset });
};
const CLASS = 'public class C\n{\n    void M()\n    {\n';

// ── SC-19: an unterminated multi-line construct keeps the state it started on earlier lines ─────────────────────────
describe('SC-19 unterminated multi-line comments and strings are not code', () => {
  it.each([
    ['block comment', `${CLASS}        /* still typing\n        more words\n        |\n    }\n}\n`],
    ['block comment on the line itself', `${CLASS}        /* note |\n    }\n}\n`],
    ['verbatim string', `${CLASS}        var s = @"first line\n        second line\n        |\n    }\n}\n`],
    ['verbatim interpolated string', `${CLASS}        var s = $@"first {x}\n        second line\n        |\n    }\n}\n`],
    ['raw string', `${CLASS}        var s = """\n        raw text\n        |\n    }\n}\n`],
    ['raw interpolated string', `${CLASS}        var s = $"""\n        raw {x} text\n        |\n    }\n}\n`],
    ['interpolated string with an unclosed hole', `${CLASS}        var s = $"a {x\n        |\n    }\n}\n`],
  ])('%s: the caret on a later line is not code', (_name, src) => {
    const ctx = at(src);
    expect(tokenize(src.replace('|', '')).ok).toBe(false);
    expect(ctx.inCode).toBe(false);
    expect(ctx.member).toBeUndefined();
  });

  it('exact boundaries: the caret right before the opener is still code, right after it is not', () => {
    const body = `${CLASS}        var a = 1; /* open\n    }\n}\n`;
    const open = body.indexOf('/*');
    const make = (off: number) => buildContext({ path: 'A.cs', text: body, offset: off });
    expect(make(open).inCode).toBe(true); // before the unterminated opener: ordinary code (precise, token based)
    expect(make(open + 1).inCode).toBe(false);
    expect(make(open + 2).inCode).toBe(false);
    expect(make(body.length - 3).inCode).toBe(false);
    const verb = `${CLASS}        var s = @"open\n    }\n}\n`;
    const q = verb.indexOf('@"');
    expect(buildContext({ path: 'A.cs', text: verb, offset: q }).inCode).toBe(true);
    expect(buildContext({ path: 'A.cs', text: verb, offset: q + 2 }).inCode).toBe(false);
  });

  it('a caret before an earlier non-code token (comment/string) is judged by tokens, not by the broken tail', () => {
    const text = `${CLASS}        // a comment |\n        var s = @"open\n    }\n}\n`;
    expect(at(text).inCode).toBe(false);
    const code = `${CLASS}        int x = 1;|\n        var s = @"open\n    }\n}\n`;
    expect(at(code).inCode).toBe(true);
  });

  it('typing the terminator returns to code (the token ends exactly there)', () => {
    expect(at(`${CLASS}        /* done */\n        |\n    }\n}\n`).inCode).toBe(true);
    expect(at(`${CLASS}        var s = @"text";\n        |\n    }\n}\n`).inCode).toBe(true);
    expect(at(`${CLASS}        var s = """\n        raw\n        """;\n        |\n    }\n}\n`).inCode).toBe(true);
    expect(at(`${CLASS}        /* done */ |\n    }\n}\n`).inCode).toBe(true);
  });

  it('a plain unterminated string only affects its own line (the usual half-typed line)', () => {
    expect(at(`${CLASS}        var s = "abc|\n    }\n}\n`).inCode).toBe(false);
    expect(at(`${CLASS}        var s = "abc\n        |\n    }\n}\n`).inCode).toBe(true);
    expect(at(`${CLASS}        var c = 'a\n        |\n    }\n}\n`).inCode).toBe(true);
  });

  it('the model source is never asked in such places', async () => {
    for (const src of [`${CLASS}        /* open\n        |\n    }\n}\n`, `${CLASS}        var s = @"open\n        |\n    }\n}\n`, `${CLASS}        var s = """\n        |\n    }\n}\n`]) {
      let calls = 0;
      const model: SuggestionSource = { id: 'model', slow: true, isEnabled: () => true, async *provide(_c: CompletionContext): AsyncGenerator<Suggestion> { calls++; yield { text: 'x', sourceId: 'model', pattern: 'model.fim', confidence: 0.7 }; } };
      const o = new GhostOrchestrator({ sources: () => [model], delayMs: () => 0, gate: createGate({ candidates: null }) });
      expect(await o.suggest(at(src), new AbortController().signal)).toEqual([]);
      expect(calls).toBe(0);
    }
  });
});

// ── SC-23: generic methods are members too ───────────────────────────────────────────────────────────────────────────
describe('SC-23 generic method headers', () => {
  const inBody = (header: string, tail = '') => at(`public class C\n{\n    ${header}${tail}\n    {\n        |\n    }\n}\n`);

  it.each([
    ['public T Echo<T>(T value)', 'Echo', 'T', [['T', 'value']]],
    ['public static TOut Map<TIn, TOut>(TIn input, Func<TIn, TOut> map)', 'Map', 'TOut', [['TIn', 'input'], ['Func<TIn, TOut>', 'map']]],
    ['public Task<List<T>> LoadAsync<T>(string key, int n = 3)', 'LoadAsync', 'Task<List<T>>', [['string', 'key'], ['int', 'n']]],
    ['public Dictionary<string, List<int>> Group<T>(IEnumerable<T> items)', 'Group', 'Dictionary<string, List<int>>', [['IEnumerable<T>', 'items']]],
    ['private async Task<T> Run<T>(Func<Task<T>> f, CancellationToken ct)', 'Run', 'Task<T>', [['Func<Task<T>>', 'f'], ['CancellationToken', 'ct']]],
    ['public void Plain(int a)', 'Plain', 'void', [['int', 'a']]],
  ])('%s', (header, name, ret, params) => {
    const m = inBody(header).member;
    expect(m).toBeDefined();
    expect(m!.kind).toBe('method');
    expect(m!.name).toBe(name);
    expect(m!.returnType).toBe(ret);
    expect(m!.params.map((p) => [p.type, p.name])).toEqual(params);
  });

  it.each([
    ['class / struct constraints', 'public T Make<T>(T seed)', ' where T : class, new()'],
    ['struct constraint', 'public T Make<T>(T seed)', ' where T : struct'],
    ['nested generic constraint', 'public T Make<T, U>(T seed)', ' where T : IComparable<T>, IList<Dictionary<string, U>> where U : notnull'],
  ])('constraints: %s', (_n, header, tail) => {
    const ctx = inBody(header, tail);
    expect(ctx.member?.name).toBe('Make');
    expect(ctx.member?.returnType).toBe('T');
    expect(ctx.member?.params).toHaveLength(1);
    expect(ctx.locals.has('seed')).toBe(true);
  });

  it('explicit interface implementation keeps the real method name and return type', () => {
    for (const [h, name, ret] of [['T IRepo.Get<T>(int id)', 'Get', 'T'], ['void IRepo<int>.Save<T>(T item)', 'Save', 'void'], ['int System.IComparable.CompareTo(object o)', 'CompareTo', 'int']] as const) {
      const m = inBody(h).member;
      expect(m?.name).toBe(name);
      expect(m?.returnType).toBe(ret);
    }
  });

  it('a generic constructor-like or operator-less header is not mistaken for a method', () => {
    const m = at('public class Box<T>\n{\n    public Box(T v)\n    {\n        |\n    }\n}\n').member;
    expect(m?.kind).toBe('ctor');
    expect(m?.name).toBe('Box');
  });
});

describe('SC-23 a real pattern source works on a generic method', () => {
  it('GuardSource guards the reference parameters of a generic method', async () => {
    const { collect, ctxAt, on } = await import('./ghostHarness');
    const { GuardSource } = await import('../sources/guard');
    const src = 'public class Svc\n{\n    public void Save<T>(T item, Order order) where T : class\n    {\n        |\n    }\n}\npublic class Order { }\n';
    const out = await collect(new GuardSource(on), ctxAt(src));
    expect(out.length).toBeGreaterThan(0);
    expect(out[0].text).toContain('nameof(order)');
    expect(out[0].text).not.toContain('nameof(item)'); // a generic parameter is never guessed to be a reference type
  });
});

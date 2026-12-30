/** Deterministic synthetic C# project for benchmarks (seeded PRNG: the same seed always gives the same text). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES = ['string', 'int', 'bool', 'double', 'DateTime', 'List<string>', 'Dictionary<string, int>', 'Guid'];

export function synthClass(i: number, members: number, seed = i + 1): string {
  const r = rng(seed);
  const pick = <T,>(a: T[]): T => a[Math.floor(r() * a.length)];
  const name = `Model${i}`;
  const out: string[] = [
    'using System;', 'using System.Collections.Generic;', 'using System.ComponentModel;', 'using System.Linq;', '',
    `namespace Synth.Area${i % 17}`, '{', `    public class ${name}ViewModel : ObservableObject`, '    {', `        private readonly IService${i % 9} _service;`,
  ];
  for (let m = 0; m < members; m++) {
    const t = pick(TYPES);
    const kind = r();
    if (kind < 0.3) {
      out.push(`        private ${t} _p${m};`, `        public ${t} P${m}`, '        {', `            get => _p${m};`, `            set => SetProperty(ref _p${m}, value);`, '        }', '');
    } else if (kind < 0.7) {
      out.push(
        `        public ${t} Compute${m}(int a, string b)`, '        {', '            if (a < 0)', '            {', '                throw new ArgumentOutOfRangeException(nameof(a));', '            }',
        '            var items = new List<string>();', '            foreach (var ch in b)', '            {', '                items.Add(ch.ToString());', '            }',
        `            return default(${t});`, '        }', '');
    } else {
      out.push(`        public async Task<${t}> Load${m}Async(string key)`, '        {', '            if (key == null) return default;', `            var data = await _service.GetAsync(key);`, '            return data;', '        }', '');
    }
  }
  out.push('    }', '}', '');
  return out.join('\n');
}

export function synthProject(files: number, members = 8): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < files; i++) m.set(`C:/Proj/Area${i % 17}/Model${i}ViewModel.cs`, synthClass(i, members));
  return m;
}

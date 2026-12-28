import { inferKinds } from './exprKind';

/**
 * Detects expressions that denote a *type or namespace* rather than a value (`Console`, `System.IO.Path`, `string`, a class declared
 * in the same file). Postfix templates (`.if`, `.var`, `.cw` …) operate on values, so offering them after `Console.` only buries the
 * members the user actually wants.
 */
const KEYWORD_TYPES = new Set(['bool', 'byte', 'sbyte', 'char', 'decimal', 'double', 'float', 'int', 'uint', 'long', 'ulong', 'short', 'ushort', 'object', 'string', 'nint', 'nuint']);
const WELL_KNOWN_TYPES = new Set([
  'Console', 'Math', 'MathF', 'Path', 'File', 'Directory', 'Environment', 'Convert', 'String', 'Guid', 'DateTime', 'DateTimeOffset', 'TimeSpan',
  'DateOnly', 'TimeOnly', 'Task', 'Enumerable', 'Queryable', 'Thread', 'ThreadPool', 'Process', 'Encoding', 'Debug', 'Debugger', 'Trace', 'Activator',
  'Array', 'Buffer', 'GC', 'Marshal', 'Interlocked', 'Monitor', 'Volatile', 'Parallel', 'Timeout', 'Stopwatch', 'Assembly', 'AppContext', 'AppDomain',
  'BitConverter', 'Char', 'Double', 'Single', 'Int16', 'Int32', 'Int64', 'UInt32', 'UInt64', 'Byte', 'Boolean', 'Decimal', 'Enum', 'Type', 'Uri',
  'Regex', 'CultureInfo', 'Application', 'Colors', 'Brushes', 'Keyboard', 'Mouse', 'MessageBox', 'Clipboard', 'Cursors', 'SystemColors',
  'SystemParameters', 'Visibility', 'Object', 'Nullable', 'Lazy', 'Tuple', 'ValueTuple', 'Comparer', 'EqualityComparer', 'ArrayPool', 'Unsafe',
  'MemoryMarshal', 'RuntimeInformation', 'RuntimeHelpers', 'ArgumentNullException', 'ArgumentException', 'Interop', 'CancellationToken',
  'Random', 'Version', 'Delegate', 'Exception', 'Attribute', 'Stream', 'StreamReader', 'StreamWriter', 'FileInfo', 'DirectoryInfo', 'Dispatcher',
]);
const NAMESPACE_ROOTS = new Set(['System', 'Microsoft', 'Windows']);

const CHAIN = /^[\p{L}_][\p{L}\p{N}_]*(?:\s*\.\s*[\p{L}_][\p{L}\p{N}_]*)*$/u;
const LIMIT = 400_000;

/** Namespaces imported by `using` directives (and all their prefixes), cached per file text identity. */
let usingKey: string | null = null;
let usingSet: Set<string> = new Set();
function importedNamespaces(text: string): Set<string> {
  // Only the head of the file can hold `using` directives; scanning it is cheap and the result is cached by that head.
  const head = text.slice(0, 6000);
  if (head === usingKey) return usingSet;
  const set = new Set<string>();
  for (const m of head.matchAll(/^[ \t]*(?:global\s+)?using\s+(?:static\s+)?(?:[\w]+\s*=\s*)?([\w.]+)\s*;/gm)) {
    const parts = m[1].split('.');
    for (let i = 1; i <= parts.length; i++) set.add(parts.slice(0, i).join('.'));
  }
  usingKey = head;
  usingSet = set;
  return set;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function isTypeNameExpression(expr: string, fileText: string, offset: number): boolean {
  const e = expr.trim().replace(/\s*\.\s*/g, '.');
  if (!e || !CHAIN.test(e)) return false;
  const parts = e.split('.');
  const first = parts[0];
  const last = parts[parts.length - 1];
  if (parts.length === 1 && KEYWORD_TYPES.has(last)) return true;
  if (NAMESPACE_ROOTS.has(first)) return true;
  if (fileText.length > LIMIT) return WELL_KNOWN_TYPES.has(last) && /^[A-Z]/.test(last);
  // A class/struct/enum/interface/record declared in this file.
  if (new RegExp(`\\b(?:class|struct|enum|interface|record(?:\\s+(?:class|struct))?)\\s+${esc(last)}\\b`).test(fileText)) return true;
  // A variable / field / property / parameter of that name declared in the file means it is a value.
  if (inferKinds(e, fileText, offset).known) return false;
  if (importedNamespaces(fileText).has(e)) return true;
  if (WELL_KNOWN_TYPES.has(last) && /^[A-Z]/.test(last)) return true;
  return false;
}

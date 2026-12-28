/**
 * Cheap, line-local context checks used to decide whether *snippet-like* completion items (live templates, postfix templates,
 * server snippets) make sense at a caret position. Everything here works on the text of the current line only, so it is safe to
 * call on every keystroke even in huge files and on weak machines.
 */

/** `true` when the identifier being typed is a member access: `Console.Wr|`, `x?.Foo|`, `Alias::Type|`, `p->Field|`. Ranges (`..`) are not member access. */
export function isMemberAccessPrefix(beforeWord: string): boolean {
  const t = beforeWord.replace(/\s+$/, '');
  if (t.endsWith('?.') || t.endsWith('::') || t.endsWith('->')) return true;
  return t.endsWith('.') && !t.endsWith('..');
}

/** `true` when the end of `prefix` (the part of the line before the caret) lies inside a `//` comment or a single-line string/char literal. */
export function inLineCommentOrString(prefix: string): boolean {
  let i = 0;
  const n = prefix.length;
  while (i < n) {
    const c = prefix[i];
    const nx = prefix[i + 1];
    if (c === '/' && nx === '/') return true;
    if (c === '/' && nx === '*') {
      const end = prefix.indexOf('*/', i + 2);
      if (end < 0) return true;
      i = end + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const verbatim = c === '"' && (prefix[i - 1] === '@' || (prefix[i - 1] === '$' && prefix[i - 2] === '@') || (prefix[i - 1] === '@' && prefix[i - 2] === '$'));
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = prefix[j];
        if (!verbatim && d === '\\') { j += 2; continue; }
        if (d === c) {
          if (verbatim && prefix[j + 1] === '"') { j += 2; continue; }
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) return true;
      i = j + 1;
      continue;
    }
    i++;
  }
  return false;
}

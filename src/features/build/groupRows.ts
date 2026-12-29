import { useCallback, useState } from 'react';

/** Items per key, in first-seen order (the grouping both the Build and the Problems panel do before flattening to rows). */
export function groupBy<T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** A copy of `set` with `key` added or removed. */
export function toggled(set: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(set);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Which group headers are collapsed (shared by Build and Problems). */
export function useCollapsedGroups(): { collapsed: ReadonlySet<string>; toggle: (key: string) => void; expandAll: () => void; collapseAll: (keys: readonly string[]) => void } {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((key: string) => setCollapsed((s) => toggled(s, key)), []);
  const expandAll = useCallback(() => setCollapsed(new Set()), []);
  const collapseAll = useCallback((keys: readonly string[]) => setCollapsed(new Set(keys)), []);
  return { collapsed, toggle, expandAll, collapseAll };
}

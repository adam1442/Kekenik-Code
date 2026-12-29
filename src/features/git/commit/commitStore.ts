import { create } from 'zustand';
import type { FileChange } from '../types';

export type GroupBy = 'directory' | 'none';

interface CommitUi {
  /** Tracked changes the user unchecked (default: checked). */
  unchecked: Set<string>;
  /** Untracked files the user checked (default: unchecked). */
  checkedU: Set<string>;
  message: string;
  amend: boolean;
  signoff: boolean;
  groupBy: GroupBy;
  preview: boolean;
  /** `${root}\0${path}` of files staged hunk by hunk. */
  partial: Set<string>;
  markPartial(root: string, paths: readonly string[], value: boolean): void;
  setMessage(m: string): void;
  setAmend(v: boolean): void;
  setSignoff(v: boolean): void;
  setGroupBy(g: GroupBy): void;
  setPreview(v: boolean): void;
  setChecked(files: readonly FileChange[], value: boolean): void;
  reset(): void;
}

export const useCommitUi = create<CommitUi>((set) => ({
  unchecked: new Set(),
  checkedU: new Set(),
  message: '',
  amend: false,
  signoff: false,
  groupBy: 'directory',
  preview: false,
  partial: new Set(),
  markPartial: (root, paths, value) =>
    set((s) => {
      const partial = new Set(s.partial);
      for (const p of paths) {
        if (value) partial.add(partialKey(root, p));
        else partial.delete(partialKey(root, p));
      }
      return { partial };
    }),
  setMessage: (message) => set({ message }),
  setAmend: (amend) => set({ amend }),
  setSignoff: (signoff) => set({ signoff }),
  setGroupBy: (groupBy) => set({ groupBy }),
  setPreview: (preview) => set({ preview }),
  setChecked: (files, value) =>
    set((s) => {
      const unchecked = new Set(s.unchecked);
      const checkedU = new Set(s.checkedU);
      for (const f of files) {
        if (f.kind === 'untracked') {
          if (value) checkedU.add(f.path);
          else checkedU.delete(f.path);
        } else if (value) unchecked.delete(f.path);
        else unchecked.add(f.path);
      }
      return { unchecked, checkedU };
    }),
  reset: () => set({ unchecked: new Set(), checkedU: new Set(), message: '', amend: false }),
}));

export const partialKey = (root: string, path: string): string => `${root}\0${path}`;

export const isChecked = (c: FileChange, unchecked: ReadonlySet<string>, checkedU: ReadonlySet<string>): boolean => (c.kind === 'untracked' ? checkedU.has(c.path) : !unchecked.has(c.path));

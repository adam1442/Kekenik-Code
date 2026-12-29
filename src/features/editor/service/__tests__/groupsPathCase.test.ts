import { afterEach, describe, expect, it } from 'vitest';
import { groupsActions, useGroups } from '../groupsStore';

const P = 'C:/Work/App/Main.cs';
/** The same file as another tool may spell it (drive letter, case, separators). */
const Q = 'c:\\work\\app\\main.cs';
const OTHER = 'C:/Work/App/Other.cs';
const group = (id = 1) => useGroups.getState().groups[id];
const paths = (id = 1): string[] => group(id).tabs.map((t) => t.path);

afterEach(() => useGroups.setState({ groups: { 1: { id: 1, tabs: [], active: null } }, layout: { kind: 'leaf', groupId: 1 }, focused: 1, mru: [], closed: [] }));

describe('tab paths are compared normalised (L-05)', () => {
  const open = (): void => {
    groupsActions.openTab(P);
    groupsActions.openTab(OTHER);
  };

  it('closeTab closes it and picks another active tab', () => {
    open();
    groupsActions.activateTab(1, P);
    groupsActions.closeTab(1, Q);
    expect(paths()).toEqual([OTHER]);
    expect(group().active).toBe(OTHER);
    expect(useGroups.getState().closed).toEqual([P]);
  });

  it('activateTab activates the tab under its own spelling', () => {
    open();
    groupsActions.activateTab(1, Q);
    expect(group().active).toBe(P);
    expect(useGroups.getState().mru[0]).toBe(P);
  });

  it('setPinned pins it', () => {
    groupsActions.openTab(OTHER);
    groupsActions.openTab(P);
    groupsActions.setPinned(1, Q, true);
    expect(group().tabs[0]).toEqual({ path: P, pinned: true });
  });

  it('moveTab reorders within a group and moves between groups', () => {
    open();
    groupsActions.moveTab(1, 1, Q, 2);
    expect(paths()).toEqual([OTHER, P]);
    const id = groupsActions.split(1, 'row', OTHER)!;
    groupsActions.moveTab(1, id, Q, 1);
    expect(paths(1)).toEqual([OTHER]);
    expect(paths(id)).toEqual([OTHER, P]);
    expect(useGroups.getState().closed).toEqual([]);
  });
});

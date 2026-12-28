/** Switch for Monaco's color swatches; a color plugin turns it on while it is active. */
import { create } from 'zustand';

export const useColorDecorators = create<{ users: number }>(() => ({ users: 0 }));
export const colorDecoratorsOn = (): boolean => useColorDecorators.getState().users > 0;

export function enableColorDecorators(): { dispose(): void } {
  useColorDecorators.setState((s) => ({ users: s.users + 1 }));
  let done = false;
  return {
    dispose() {
      if (done) return;
      done = true;
      useColorDecorators.setState((s) => ({ users: s.users - 1 }));
    },
  };
}

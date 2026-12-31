/**
 * Resolves with `p`, or `undefined` after `ms` (the timer is always cleared). Used where the AI layer waits for the native side to stop
 * a process: a call that never returns must not block the next start of the layer forever.
 */
export async function boundedWait<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

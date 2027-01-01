/** Resolves when a scan may start: the project is open and the language server has finished loading (or is not going to). */
export interface GateInput {
  root(): string | undefined;
  /** `ServerState` of the language server. */
  serverState(): string;
}
export interface GateTimes { pollMs: number; settleMs: number; noServerMs: number; maxMs: number }
export const GATE_TIMES: GateTimes = { pollMs: 1000, settleMs: 5000, noServerMs: 20_000, maxMs: 300_000 };

export function waitForProject(input: GateInput, signal: AbortSignal, times: GateTimes = GATE_TIMES): Promise<void> {
  return new Promise((resolve) => {
    let waited = 0, idle = 0, ready = 0;
    let timer: ReturnType<typeof setTimeout>;
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    if (signal.aborted) { resolve(); return; }
    signal.addEventListener('abort', done);
    const poll = (): void => {
      timer = setTimeout(() => {
        if (!input.root()) { waited = idle = ready = 0; poll(); return; }
        const s = input.serverState();
        waited += times.pollMs;
        idle = s === 'stopped' || s === 'crashed' ? idle + times.pollMs : 0;
        // the settle time counts from the moment the server is ready, and starts over when it goes back to work
        ready = s === 'ready' || idle >= times.noServerMs || waited >= times.maxMs ? ready + times.pollMs : 0;
        if (ready > times.settleMs) done(); else poll();
      }, times.pollMs);
    };
    poll();
  });
}

// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Ipc } from '../../providers/local/tauriBackend';
import { TauriRemoteBackend } from '../tauriBackend';
import type { TransportEvent, TransportRequest } from '../types';

/** A fake of the two Tauri primitives; `answer` plays the Rust side of `ai_http_start`. */
function fakeIpc(answer: (emit: (e: Record<string, unknown>) => void) => void) {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
  const listeners = new Set<(p: unknown) => void>();
  const ipc: Ipc = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>) {
      calls.push({ cmd, args });
      if (cmd === 'ai_http_start') {
        const { requestId } = args!.request as { requestId: string };
        queueMicrotask(() => {
          for (const l of listeners) l({ requestId: 'someone-else', kind: 'end' });
          answer((e) => { for (const l of listeners) l({ requestId, ...e }); });
        });
      }
      return undefined as T;
    },
    async listen<T>(_event: string, cb: (p: T) => void) {
      listeners.add(cb as (p: unknown) => void);
      return () => void listeners.delete(cb as (p: unknown) => void);
    },
  };
  return { ipc, calls, listeners };
}

const req: TransportRequest = { providerId: 'groq', kind: 'chat', body: { model: 'm' } };

describe('TauriRemoteBackend', () => {
  it('turns ai://remote events into transport events and leaves no listener', async () => {
    const f = fakeIpc((emit) => {
      emit({ kind: 'response', status: 200, headers: { 'retry-after': '1' } });
      emit({ kind: 'sse', data: ['x'] });
      emit({ kind: 'end' });
    });
    const got: TransportEvent[] = [];
    for await (const e of new TauriRemoteBackend(f.ipc).request(req, new AbortController().signal)) got.push(e);
    expect(got.map((e) => e.kind)).toEqual(['response', 'sse', 'end']);
    expect(f.listeners.size).toBe(0);
    expect(f.calls.map((c) => c.cmd)).toEqual(['ai_http_start']);
  });

  it('abort cancels the native request and ends the iteration', async () => {
    const f = fakeIpc((emit) => emit({ kind: 'sse', data: ['x'] }));
    const ctl = new AbortController();
    for await (const _ of new TauriRemoteBackend(f.ipc).request(req, ctl.signal)) ctl.abort();
    expect(f.calls.map((c) => c.cmd)).toEqual(['ai_http_start', 'ai_http_cancel']);
    expect(f.listeners.size).toBe(0);
  });

  it('a consumer that stops early cancels too', async () => {
    const f = fakeIpc((emit) => emit({ kind: 'sse', data: ['x'] }));
    for await (const _ of new TauriRemoteBackend(f.ipc).request(req, new AbortController().signal)) break;
    expect(f.calls.at(-1)!.cmd).toBe('ai_http_cancel');
    expect(f.listeners.size).toBe(0);
  });
});

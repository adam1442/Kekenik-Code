import type { AutoRouter, RequestInfo } from '../remote/router';
import { useAiStatus, type AiStatus } from './status';
import { headerRows, localRows, nearLimit, SOURCE_LABEL, tightest } from './summary';
import type { QuotaState } from '../remote/quota';

export function statusOf({ candidate: c, proxied, record }: RequestInfo, state: QuotaState, now: number): AiStatus {
  const local = localRows(c.def, c.model, state, [record], now);
  const header = headerRows(c.provider, c.model, [record], now);
  const row = c.provider === 'local' ? undefined : tightest([...header, ...local]);
  const parked = [state.parked[c.provider], state.parked[`${c.provider}/${c.model}`]].find((p) => p && p.until > now);
  return {
    model: `${c.def.name ?? c.provider} · ${c.model}`,
    quota: parked ? `cooling down (${parked.kind})` : row ? `${row.remaining} left (${row.window.toLowerCase()}, ${SOURCE_LABEL[row.source!].toLowerCase()})` : 'quota unknown',
    near: !!parked || nearLimit(row),
    route: c.provider === 'local' ? 'Local' : proxied ? 'Proxy' : 'Direct',
    at: now,
  };
}

export function publishStatus(router: AutoRouter, info: RequestInfo): void {
  void router.quotaState().then((state) => useAiStatus.setState({ status: statusOf(info, state, Date.now()) }));
}

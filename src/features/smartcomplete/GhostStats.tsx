import { useState } from 'react';
import { useSettings } from '@/state/settings.store';
import { multiplierOf, type BehaviorData, type Counts } from './ghost/behavior';
import type { GhostRuntime } from './ghost/runtime';

export interface StatRow { key: string; counts: Counts; /** Share of shown suggestions that were accepted (fully or in part), 0..1; `null` below 5 impressions. */ acceptRate: number | null; /** What the learning currently multiplies this entry's confidence by. */ weight: number }

const rows = (m: Record<string, Counts>, limit: number): StatRow[] => Object.entries(m)
  .map(([key, counts]) => ({ key, counts, acceptRate: counts.shown >= 5 ? Math.min(1, (counts.accepted + counts.partial) / counts.shown) : null, weight: multiplierOf(counts) }))
  .sort((a, b) => b.counts.shown - a.counts.shown || a.key.localeCompare(b.key))
  .slice(0, limit);

/** Pure view model of the behaviour counters (what the settings page shows). */
export function summarizeBehavior(data: BehaviorData, limit = 12): { sources: StatRow[]; patterns: StatRow[] } {
  return { sources: rows(data.sources, 8), patterns: rows(data.patterns, limit) };
}

const cell = { padding: '2px 8px', textAlign: 'right' } as const;
const pct = (v: number | null): string => (v === null ? '–' : `${Math.round(v * 100)}%`);

function Table({ title, list }: { title: string; list: StatRow[] }) {
  return (
    <div style={{ margin: '8px 0' }}>
      <div className="st-title">{title}</div>
      {list.length === 0 ? <div className="st-note">No suggestions seen yet.</div> : (
        <table style={{ borderCollapse: 'collapse', fontSize: 'var(--fs-small)', width: '100%' }}>
          <thead>
            <tr style={{ color: 'var(--text-2)', borderBottom: '1px solid var(--border)' }}>
              <th style={{ ...cell, textAlign: 'left', paddingLeft: 0 }}>Name</th><th style={cell}>Shown</th><th style={cell}>Accepted</th><th style={cell}>Partly</th><th style={cell}>Rejected</th><th style={cell}>Edited after</th><th style={cell}>Accept rate</th><th style={cell}>Weight</th>
            </tr>
          </thead>
          <tbody>
            {list.map((r) => (
              <tr key={r.key} style={{ borderBottom: '1px solid var(--border)' }}>
                <td style={{ ...cell, textAlign: 'left', paddingLeft: 0, color: 'var(--text)' }}>{r.key}</td>
                <td style={cell}>{r.counts.shown}</td><td style={cell}>{r.counts.accepted}</td><td style={cell}>{r.counts.partial}</td><td style={cell}>{r.counts.rejected}</td><td style={cell}>{r.counts.edited}</td>
                <td style={cell}>{pct(r.acceptRate)}</td><td style={{ ...cell, color: 'var(--text-2)' }}>×{r.weight.toFixed(2)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Ghost-text section of the Smart Completion page: index status and what the user did with each source / pattern. */
function Reasons({ ghost }: { ghost: GhostRuntime }) {
  const [, refresh] = useState(0);
  const { last, totals } = ghost.diagnostics.report();
  return (
    <div style={{ margin: '8px 0' }}>
      <div className="st-title">Why nothing was suggested</div>
      <button type="button" onClick={() => refresh((n) => n + 1)}>Refresh</button>
      <div className="st-note">Last request: {last.length ? last.join(', ') : 'nothing recorded yet'}</div>
      {totals.slice(0, 30).map(([reason, n]) => <div key={reason} className="st-note">{n} × {reason}</div>)}
    </div>
  );
}

export function GhostStats({ ghost }: { ghost: GhostRuntime | null }) {
  const debug = useSettings((s) => s.values['smart.ghostDebug'] === true);
  if (!ghost) return <div className="st-note">Ghost text is off (or still starting), so there is nothing to show.</div>;
  const ix = ghost.index.stats();
  const { sources, patterns } = summarizeBehavior(ghost.behavior.snapshot());
  return (
    <div>
      <div className="st-note">
        Index ({ix.state}): {ix.files} C# file(s), {ix.xaml} XAML file(s), {ix.types} type(s), {(ix.bytes / (1024 * 1024)).toFixed(1)} MB
        {ghost.index.mode === 'file' ? ' — only the current file; turn on “Index the project” for cross-file suggestions.' : '.'}
      </div>
      <div className="st-note">“Weight” scales a source or pattern’s confidence from 0.35 to 1.5 once it has been seen 5 times. Only counters are stored — never code.</div>
      <Table title="Sources" list={sources} />
      <Table title="Patterns" list={patterns} />
      {debug && <Reasons ghost={ghost} />}
    </div>
  );
}

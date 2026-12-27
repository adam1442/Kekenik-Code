import { useEffect, useState } from 'react';
import { Select } from '@/ui/Select';
import { hasLaunch, NO_LAUNCH, projectProfiles } from '../model/launchOptions';
import { readLaunchProfiles } from '../session/launchSettings';
import { launchKey, useProfilerUi } from '../store/uiStore';
import { UI } from '../strings.ui';

/** Collapsed "Advanced" section of the start screen: how the profiler starts a project. */
export function LaunchOptionsSection({ projectPath, disabled }: { projectPath: string; disabled?: boolean }) {
  const o = useProfilerUi((s) => s.launch[launchKey(projectPath)]) ?? NO_LAUNCH;
  const setLaunch = useProfilerUi((s) => s.setLaunch);
  const [open, setOpen] = useState(false);
  const [names, setNames] = useState<string[] | null>(null);

  useEffect(() => {
    setNames(null);
    if (!open) return;
    let live = true;
    void readLaunchProfiles(projectPath).catch(() => []).then((list) => { if (live) setNames(projectProfiles(list).map((p) => p.name)); });
    return () => { live = false; };
  }, [open, projectPath]);

  const profiles = [{ value: '', label: UI.launch.noProfile }, ...(names ?? []).map((n) => ({ value: n, label: n }))];
  if (o.profile && !names?.includes(o.profile)) profiles.push({ value: o.profile, label: names ? UI.launch.notFound(o.profile) : o.profile });

  return (
    <details className="kp-launch" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{UI.launch.title}{hasLaunch(o) && <span className="kp-muted"> · {UI.launch.inUse}</span>}</summary>
      <div className="kp-launch-body">
        <div className="kp-field">{UI.launch.profile}
          <Select aria-label={UI.launch.profile} disabled={disabled} dir="auto" options={profiles} value={o.profile} onChange={(profile) => setLaunch(projectPath, { profile })} />
        </div>
        <label className="kp-field">{UI.launch.args}
          <input className="input" dir="auto" spellCheck={false} autoComplete="off" disabled={disabled} value={o.args} onChange={(e) => setLaunch(projectPath, { args: e.target.value })} />
        </label>
        <label className="kp-field">{UI.launch.env}
          <textarea className="input" dir="ltr" rows={3} spellCheck={false} autoComplete="off" disabled={disabled} placeholder={UI.launch.envPlaceholder} value={o.env} onChange={(e) => setLaunch(projectPath, { env: e.target.value })} />
        </label>
        <p className="kp-muted">{UI.launch.note}</p>
      </div>
    </details>
  );
}

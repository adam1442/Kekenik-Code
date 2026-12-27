import { platform } from '@/app/services';
import { normalizeKey } from '@/platform/path';

/**
 * Two separate gates. Workspace Trust (`features/trust/trustCore`, checked by `hostClient`) decides whether the preview host may
 * start at all. On top of it, loading project assemblies runs project code, so it needs its own confirmation per project: a "Yes"
 * is stored (KeyValueStore), a "No" lasts until the app is closed.
 */
const key = (root: string): string => `xaml.preview.assemblyTrust:${normalizeKey(root)}`;

export async function isAssemblyTrusted(root: string): Promise<boolean> {
  try {
    return (await platform().store.get<boolean>(key(root))) === true;
  } catch {
    return false;
  }
}

/** "No" answers, kept until the app is closed: without this every save would open the dialog again. */
const declined = new Set<string>();
/** Open dialogs, so that two previews rendering at once ask one question. */
const asking = new Map<string, Promise<boolean>>();

/** The user pressed "Confirm…": ask again, for the project and for the projects that reference it. */
export function askAssemblyTrustAgain(): void {
  declined.clear();
}

export async function confirmAssemblyTrust(root: string): Promise<boolean> {
  if (await isAssemblyTrusted(root)) return true;
  const k = key(root);
  if (declined.has(k)) return false;
  let answer = asking.get(k);
  if (!answer) {
    answer = ask(root).finally(() => asking.delete(k));
    asking.set(k, answer);
  }
  return answer;
}

async function ask(root: string): Promise<boolean> {
  const { confirmBox } = await import('@/features/resx/resxDialogs');
  const ok = await confirmBox(
    'Load project assemblies in the XAML preview?',
    'Loading project assemblies runs project code in the preview process (static constructors, d:DesignInstance view-model constructors). Only continue for code you trust. This choice is remembered for this workspace.',
    'Load and run',
  );
  if (ok) await platform().store.set(key(root), true);
  else declined.add(key(root));
  return ok;
}

export async function revokeAssemblyTrust(root: string): Promise<void> {
  await platform().store.delete(key(root));
}

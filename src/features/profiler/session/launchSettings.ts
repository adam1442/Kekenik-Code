import { platform } from '@/app/services';
import { parseLaunchSettings } from '@/features/project/projectLoader';
import type { LaunchProfile } from '@/features/project/types';
import { readText } from '@/platform/fsUtils';
import { dirname, join } from '@/platform/path';

/** Read at the moment of use, so edits to the file count and its values are never kept by the profiler. */
export async function readLaunchProfiles(projectPath: string): Promise<LaunchProfile[]> {
  const path = join(dirname(projectPath), 'Properties', 'launchSettings.json');
  if (!(await platform().fs.stat(path))) return [];
  return parseLaunchSettings(await readText(platform().fs, path));
}

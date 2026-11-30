import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveAbsoluteDirOverride } from '../../shared/file-access/absolute-dir-override'

export function getDevinDataDirectory(): string {
  const dataRoot =
    process.platform === 'win32'
      ? process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming')
      : process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share')
  return resolveAbsoluteDirOverride(process.env.DEVIN_HOME, join(dataRoot, 'devin', 'cli'))
}

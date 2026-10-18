import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

/** 应用数据目录：KAZE_HOME 优先，否则按系统惯例。 */
export function dataDir(): string {
  const dir =
    process.env.KAZE_HOME ??
    (platform() === 'darwin'
      ? join(homedir(), 'Library', 'Application Support', 'Kaze')
      : platform() === 'win32'
        ? join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Kaze')
        : join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'kaze'));
  mkdirSync(dir, { recursive: true });
  return dir;
}

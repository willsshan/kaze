// 帮用户找到已有的笔记库：读 Obsidian 自己记录的库列表。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function defaultVaultPath(): string {
  // 测试时用环境变量指到临时目录，免得在真实的主目录里新建
  return process.env.KAZE_DEFAULT_VAULT ?? join(homedir(), 'Kaze');
}

/** Obsidian 记录库列表的文件，各系统位置不同 */
export function obsidianConfig(platform = process.platform, env = process.env, home = homedir()): string {
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', 'obsidian', 'obsidian.json');
  if (platform === 'win32') return join(env.APPDATA ?? join(home, 'AppData', 'Roaming'), 'obsidian', 'obsidian.json');
  return join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'obsidian', 'obsidian.json');
}

export function detectObsidianVaults(): string[] {
  const file = obsidianConfig();
  try {
    const data = JSON.parse(readFileSync(file, 'utf-8')) as { vaults?: Record<string, { path: string; ts?: number }> };
    return Object.values(data.vaults ?? {})
      .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
      .map((v) => v.path)
      .filter((p) => existsSync(p));
  } catch {
    return [];
  }
}

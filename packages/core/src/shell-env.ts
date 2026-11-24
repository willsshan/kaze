// 从桌面图标启动的应用拿不到终端里的 PATH（npx、uvx、brew 装的命令都找不到），这里用登录 shell 取一次。
// MCP 服务和工作文件夹里执行的命令都用它。
import { execFileSync } from 'node:child_process';

let cached: string | undefined;

export function shellPath(refresh = false): string {
  if (cached !== undefined && !refresh) return cached;
  let p = process.env.PATH ?? '';
  if (process.platform !== 'win32') {
    try {
      const out = execFileSync(process.env.SHELL || '/bin/zsh', ['-ilc', 'printf "__KZ__%s__KZ__" "$PATH"'], { timeout: 5000, encoding: 'utf-8' });
      const m = /__KZ__(.*)__KZ__/.exec(out);
      if (m) p = m[1];
    } catch {
      // 取不到就用自带的 PATH
    }
    const home = process.env.HOME ?? '';
    const extra = [
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      ...(home ? [`${home}/.local/bin`, `${home}/go/bin`, `${home}/.cargo/bin`, `${home}/.asdf/shims`, `${home}/.local/share/mise/shims`] : []),
    ];
    p = [...new Set([...p.split(':'), ...extra])].filter(Boolean).join(':');
  }
  return (cached = p);
}

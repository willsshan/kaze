// 自动发现电脑上已安装的 Chromium 系浏览器（Chrome / Edge / Brave / Chromium 等），
// 免去打包或下载几百 MB 的内置浏览器。用户也可以在设置里手动指定可执行文件，或连到已有的 CDP 调试端口。
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

export type DetectedBrowser = {
  id: string;
  name: string;
  path: string;
};

const MAC_CANDIDATES: DetectedBrowser[] = [
  { id: 'chrome', name: 'Google Chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
  { id: 'edge', name: 'Microsoft Edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
  { id: 'brave', name: 'Brave Browser', path: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' },
  { id: 'chromium', name: 'Chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' },
  { id: 'chrome-canary', name: 'Google Chrome Canary', path: '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary' },
  { id: 'arc', name: 'Arc', path: '/Applications/Arc.app/Contents/MacOS/Arc' },
];

function winCandidates(): DetectedBrowser[] {
  const roots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter((x): x is string => !!x);
  const specs: { id: string; name: string; rel: string }[] = [
    { id: 'chrome', name: 'Google Chrome', rel: join('Google', 'Chrome', 'Application', 'chrome.exe') },
    { id: 'edge', name: 'Microsoft Edge', rel: join('Microsoft', 'Edge', 'Application', 'msedge.exe') },
    { id: 'brave', name: 'Brave Browser', rel: join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe') },
    { id: 'chromium', name: 'Chromium', rel: join('Chromium', 'Application', 'chrome.exe') },
  ];
  const out: DetectedBrowser[] = [];
  for (const s of specs) {
    for (const root of roots) out.push({ id: s.id, name: s.name, path: join(root, s.rel) });
  }
  return out;
}

const LINUX_COMMANDS: { id: string; name: string; bin: string }[] = [
  { id: 'chrome', name: 'Google Chrome', bin: 'google-chrome' },
  { id: 'chrome-stable', name: 'Google Chrome', bin: 'google-chrome-stable' },
  { id: 'chromium', name: 'Chromium', bin: 'chromium' },
  { id: 'chromium-browser', name: 'Chromium', bin: 'chromium-browser' },
  { id: 'edge', name: 'Microsoft Edge', bin: 'microsoft-edge' },
  { id: 'brave', name: 'Brave Browser', bin: 'brave-browser' },
];

function whichLinux(bin: string): string | null {
  try {
    const out = execFileSync('which', [bin], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out && existsSync(out) ? out : null;
  } catch {
    return null;
  }
}

/** 找出本机可用的 Chromium 浏览器（按常见程度排序，去重） */
export function detectBrowsers(platform: NodeJS.Platform = process.platform): DetectedBrowser[] {
  const found: DetectedBrowser[] = [];
  const seen = new Set<string>();
  const add = (b: DetectedBrowser) => {
    const key = b.path.toLowerCase();
    if (seen.has(key) || !existsSync(b.path)) return;
    seen.add(key);
    found.push(b);
  };
  if (platform === 'darwin') {
    for (const c of MAC_CANDIDATES) add(c);
  } else if (platform === 'win32') {
    for (const c of winCandidates()) add(c);
  } else {
    for (const c of LINUX_COMMANDS) {
      const p = whichLinux(c.bin);
      if (p) add({ id: c.id, name: c.name, path: p });
    }
  }
  return found;
}

/** 决定启动哪个浏览器：用户手动填的优先，否则取自动检测到的第一个 */
export function resolveBrowserBinary(configuredPath?: string | null): DetectedBrowser | null {
  const custom = configuredPath?.trim();
  if (custom) {
    if (!existsSync(custom)) throw new Error(`找不到指定的浏览器程序：${custom}`);
    return { id: 'custom', name: '自定义浏览器', path: custom };
  }
  return detectBrowsers()[0] ?? null;
}

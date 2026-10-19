// 检查更新：启动一会儿后和之后每 6 小时看一次 GitHub Releases，有新版本就在界面上提示。
// Windows 在后台下载安装包、校验后静默安装并重新打开；macOS 安装包还没签名，不能自己替换自己，
// 下载好后打开 dmg，让用户拖进「应用程序」。走 Electron 的 net，跟系统代理设置一致。
import { app, net, shell } from 'electron';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickUpdate, releaseHighlights, type GhRelease, type UpdateInfo } from './update-logic.ts';

const RELEASES_URL = 'https://api.github.com/repos/willsshan/kaze/releases?per_page=10';
const FIRST_CHECK = 15_000;
const INTERVAL = 6 * 3600_000;

export type UpdateState = {
  current: string;
  /** 自动检查（设置里可以关） */
  auto: boolean;
  status: 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'error';
  info?: UpdateInfo & { highlights: string };
  /** 下载进度 0~1 */
  progress?: number;
  error?: string;
  checkedAt?: number;
};

export class Updater {
  private state: UpdateState;
  private file: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private downloading: AbortController | null = null;
  private readonly prefsFile: string;
  private readonly dir: string;

  constructor(kazeDir: string, private readonly onChange: (s: UpdateState) => void, private readonly onQuit: () => void) {
    this.prefsFile = join(kazeDir, 'update.json');
    this.dir = join(kazeDir, 'updates');
    const prefs = existsSync(this.prefsFile) ? (JSON.parse(readFileSync(this.prefsFile, 'utf-8')) as { auto?: boolean }) : {};
    this.state = { current: app.getVersion(), auto: prefs.auto !== false, status: 'idle' };
  }

  get(): UpdateState {
    return this.state;
  }

  private set(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch };
    this.onChange(this.state);
  }

  /** 开始定时检查。开发时（没打包）不查，除非用 KAZE_UPDATE_URL 指到测试地址 */
  start() {
    if (!app.isPackaged && !process.env.KAZE_UPDATE_URL) return;
    // 以前下载的安装包（已经装上了，或者没装）都用不着了，需要时会重新下载
    this.cleanup();
    this.schedule(FIRST_CHECK);
  }

  private schedule(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.state.auto) void this.check(false);
      this.schedule(INTERVAL);
    }, ms);
  }

  setAuto(auto: boolean) {
    writeFileSync(this.prefsFile, JSON.stringify({ auto }));
    this.set({ auto });
  }

  /** 查一次；manual 是用户点的「检查更新」，查不到也要告诉用户 */
  async check(manual: boolean): Promise<UpdateState> {
    if (this.state.status === 'checking' || this.state.status === 'downloading') return this.state;
    // 已经下载好了就不用再查
    if (this.state.status === 'ready' && !manual) return this.state;
    this.set({ status: 'checking', error: undefined });
    try {
      const res = await net.fetch(process.env.KAZE_UPDATE_URL ?? RELEASES_URL, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': `Kaze/${this.state.current}` },
      });
      if (res.status === 404) throw new Error('找不到发布页（仓库可能还没有公开）');
      if (res.status === 403) throw new Error('GitHub 暂时限制了访问次数，过一会儿再试');
      if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
      const info = pickUpdate((await res.json()) as GhRelease[], this.state.current, process.platform, process.arch);
      if (!info) {
        this.set({ status: 'latest', info: undefined, checkedAt: Date.now() });
        return this.state;
      }
      const sameReady = this.state.status === 'ready' && this.state.info?.version === info.version;
      this.set({ status: sameReady ? 'ready' : 'available', info: { ...info, highlights: releaseHighlights(info.notes) }, checkedAt: Date.now() });
      // Windows 有了新版本就在后台下载好，用户点一下就能装
      if (!sameReady && process.platform === 'win32' && info.asset) void this.download();
    } catch (e) {
      const msg = (e as Error).message;
      // 自动检查失败不打扰用户，留在原来的状态；手动检查才显示错误
      if (manual) this.set({ status: 'error', error: /net::|fetch failed/i.test(msg) ? '连不上 GitHub，检查一下网络或代理' : msg });
      else this.set({ status: this.state.info ? 'available' : 'idle' });
    }
    return this.state;
  }

  /** 下载安装包到数据目录的 updates/，边下边算 SHA-256，下完核对大小和校验值 */
  async download(): Promise<void> {
    const info = this.state.info;
    if (!info?.asset || this.state.status === 'downloading') return;
    const asset = info.asset;
    mkdirSync(this.dir, { recursive: true });
    const target = join(this.dir, asset.name);
    const part = `${target}.part`;
    const ctrl = new AbortController();
    this.downloading = ctrl;
    this.set({ status: 'downloading', progress: 0, error: undefined });
    try {
      const res = await net.fetch(asset.url, { signal: ctrl.signal, headers: { 'user-agent': `Kaze/${this.state.current}` } });
      if (!res.ok || !res.body) throw new Error(`下载失败（${res.status}）`);
      const total = asset.size || Number(res.headers.get('content-length') ?? 0);
      const hash = createHash('sha256');
      const out = createWriteStream(part);
      let got = 0;
      let lastSent = 0;
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        hash.update(value);
        if (!out.write(value)) await new Promise((r) => out.once('drain', r));
        got += value.length;
        if (total && (got - lastSent > total / 100 || got === total)) {
          lastSent = got;
          this.set({ progress: got / total });
        }
      }
      await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
      if (asset.size && got !== asset.size) throw new Error('下载的文件不完整，再试一次');
      if (asset.sha256 && hash.digest('hex') !== asset.sha256) throw new Error('下载的文件校验不通过，可能被网络篡改或损坏，已删除');
      renameSync(part, target);
      this.file = target;
      this.set({ status: 'ready', progress: 1 });
    } catch (e) {
      rmSync(part, { force: true });
      if (ctrl.signal.aborted) this.set({ status: 'available', progress: undefined });
      else this.set({ status: 'error', error: (e as Error).message, progress: undefined });
    } finally {
      this.downloading = null;
    }
  }

  cancel() {
    this.downloading?.abort();
  }

  /**
   * 安装：Windows 静默运行新的安装程序，装完自动重新打开 Kaze，这边先退出；
   * macOS 打开下载好的 dmg，退出 Kaze，让用户把新版本拖进「应用程序」替换。
   */
  async install(): Promise<string | null> {
    if (!this.file || !existsSync(this.file)) return '安装包不见了，重新下载一次';
    if (process.platform === 'win32') {
      spawn(this.file, ['/S', '--updated', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      this.onQuit();
      return null;
    }
    const err = await shell.openPath(this.file);
    if (err) return err;
    setTimeout(() => this.onQuit(), 800);
    return null;
  }

  /** 打开 Release 页面（没有对应平台的安装包，或者用户想看完整说明） */
  openPage() {
    // 只打开 GitHub 的网页
    if (this.state.info?.url.startsWith('https://github.com/')) void shell.openExternal(this.state.info.url);
  }

  /** 新版本已经装上了：清掉以前下载的安装包 */
  cleanup() {
    if (existsSync(this.dir)) rmSync(this.dir, { recursive: true, force: true });
  }
}

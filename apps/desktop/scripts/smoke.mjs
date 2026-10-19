// 真机测试：把打好的安装包真的装上、打开一次，确认 Kaze Core 和界面都能起来。
// Windows 静默安装两遍：默认位置，和带中文、空格的目录；macOS 挂载 .dmg，查签名，再从里面打开 Kaze.app。
// 数据放在临时目录（KAZE_HOME），不碰真实数据。用法：node scripts/smoke.mjs
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const release = join(import.meta.dirname, '..', 'release');
const TIMEOUT = 120_000;

/** 打开一次 Kaze，等它自检完退出；返回是否通过 */
async function launch(label, exe) {
  console.log(`\n=== ${label} ===\n${exe}`);
  const home = mkdtempSync(join(tmpdir(), 'kaze-smoke-'));
  const out = join(home, 'result.json');
  const env = { ...process.env, KAZE_SMOKE_TEST: out, KAZE_HOME: join(home, 'home'), KAZE_DEFAULT_VAULT: join(home, 'vault') };
  const child = spawn(exe, ['--enable-logging=stderr'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const timer = setTimeout(() => { log += `\n[smoke] ${TIMEOUT / 1000} 秒还没退出，强制结束\n`; child.kill(); }, TIMEOUT);
  const code = await new Promise((resolve) => {
    child.on('exit', (c, signal) => resolve(c ?? signal));
    child.on('error', (e) => { log += `\n[smoke] 启动失败：${e.message}\n`; resolve('error'); });
  });
  clearTimeout(timer);
  console.log(`退出码：${code}`);
  console.log(`--- 程序输出 ---\n${log.trim() || '（没有输出）'}`);
  const result = existsSync(out) ? JSON.parse(readFileSync(out, 'utf-8')) : null;
  console.log(`--- 自检结果 ---\n${result ? JSON.stringify(result, null, 2) : '（没有写出结果，程序在自检之前就退出了）'}`);
  rmSync(home, { recursive: true, force: true });
  return code === 0 && !!result?.ok;
}

/** 静默安装到指定目录（不给就装到默认位置），返回 Kaze.exe 的路径 */
function install(installer, dir) {
  // NSIS 的 /D= 必须放最后，路径带空格也不能加引号，所以原样传参
  const args = ['/S', ...(dir ? [`/D=${dir}`] : [])];
  const r = spawnSync(installer, args, { windowsVerbatimArguments: true, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`安装失败，退出码 ${r.status}${r.error ? `：${r.error.message}` : ''}`);
  const target = dir ?? join(process.env.LOCALAPPDATA, 'Programs', 'Kaze');
  const files = existsSync(target) ? readdirSync(target) : [];
  const missing = ['Kaze.exe', 'icudtl.dat', 'resources.pak', 'resources'].filter((f) => !files.includes(f));
  if (missing.length) throw new Error(`安装目录 ${target} 里缺少：${missing.join('、')}（实际有：${files.join('、') || '空'}）`);
  return join(target, 'Kaze.exe');
}

let ok = true;
if (process.platform === 'win32') {
  const installer = readdirSync(release).find((f) => /^Kaze-Setup-.*\.exe$/.test(f));
  if (!installer) throw new Error('release 里没有 Windows 安装包，先运行 npm run dist:win');
  for (const [label, dir] of [['默认位置', undefined], ['中文和空格路径', 'C:\\Kaze 测试\\风 Kaze']]) {
    try {
      ok = (await launch(`Windows · ${label}`, install(join(release, installer), dir))) && ok;
    } catch (e) {
      console.log(`\n=== Windows · ${label} ===\n${e.message}`);
      ok = false;
    }
  }
} else if (process.platform === 'darwin') {
  // 测用户真正拿到的东西：挂载 .dmg，先查签名完整（签名不完整的 App 从网上下载后 macOS 会说「已损坏」），再从里面打开
  const dmg = readdirSync(release).find((f) => /^Kaze-.*\.dmg$/.test(f));
  if (!dmg) throw new Error('release 里没有 .dmg，先运行 npm run dist');
  const mount = mkdtempSync(join(tmpdir(), 'kaze-dmg-'));
  const attach = spawnSync('hdiutil', ['attach', join(release, dmg), '-nobrowse', '-readonly', '-mountpoint', mount], { encoding: 'utf-8' });
  if (attach.status !== 0) throw new Error(`挂载 ${dmg} 失败：${attach.stderr}`);
  try {
    const app = join(mount, 'Kaze.app');
    console.log(`\n=== macOS · 签名检查 ===\n${app}`);
    const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { encoding: 'utf-8' });
    console.log(verify.stderr.trim());
    if (verify.status !== 0) {
      console.log('签名不完整：用户下载后打开会提示「已损坏」');
      ok = false;
    }
    ok = (await launch('macOS · 从 .dmg 打开', join(app, 'Contents', 'MacOS', 'Kaze'))) && ok;
  } finally {
    spawnSync('hdiutil', ['detach', mount, '-force']);
    rmSync(mount, { recursive: true, force: true });
  }
}

console.log(ok ? '\n真机测试通过' : '\n真机测试没有通过');
process.exit(ok ? 0 : 1);

// 在工作文件夹里执行命令：macOS 用用户的 shell，Windows 用 PowerShell。
// 不能交互（没有输入）、有超时、点停止会连子进程一起结束；输出边跑边推给界面，交给模型的部分掐头去尾控制长度。
import { spawn } from 'node:child_process';
import { shellPath } from '../shell-env.ts';

const WIN = process.platform === 'win32';
/** 交给模型的输出：保留开头和结尾 */
const HEAD = 6_000;
const TAIL = 18_000;

export type CommandResult = {
  exitCode: number | null;
  /** 给模型看的输出（太长时中间省略） */
  output: string;
  status: 'done' | 'failed' | 'timeout' | 'stopped';
  durationMs: number;
};

/** 命令的环境：去掉 Kaze 自己的 API Key，免得被命令打印出来；关掉分页和颜色 */
export function commandEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (/_API_KEY$/i.test(k) || /^KAZE_/i.test(k) || k === 'ELECTRON_RUN_AS_NODE') continue;
    env[k] = v;
  }
  if (!WIN) env.PATH = shellPath();
  return { ...env, PAGER: 'cat', GIT_PAGER: 'cat', NO_COLOR: '1', FORCE_COLOR: '0', TERM: 'dumb', GIT_TERMINAL_PROMPT: '0' };
}

/** 执行命令用的程序和参数 */
export function shellFor(command: string): { file: string; args: string[]; name: string } {
  if (WIN) {
    // 用 -EncodedCommand 传，命令里的引号和中文都不会被转义坏；输出统一成 UTF-8；外部程序失败时带回它的退出码
    const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; $ProgressPreference = 'SilentlyContinue'\n${command}\nif ($LASTEXITCODE) { exit $LASTEXITCODE }`;
    return { file: 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], name: 'PowerShell' };
  }
  const shell = process.env.SHELL || '/bin/zsh';
  return { file: shell, args: ['-c', command], name: shell.split('/').pop() ?? 'sh' };
}

function killTree(pid: number) {
  try {
    if (WIN) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // 已经退出了
  }
}

export function runCommand(opts: {
  command: string; cwd: string; timeoutMs: number; signal?: AbortSignal;
  /** 新输出（已解码的文字），界面实时显示 */
  onOutput?: (text: string) => void;
}): Promise<CommandResult> {
  const started = Date.now();
  const { file, args } = shellFor(opts.command);
  return new Promise((resolve) => {
    let head = '';
    let tail = '';
    let dropped = 0;
    const take = (text: string) => {
      opts.onOutput?.(text);
      if (head.length < HEAD) {
        const room = HEAD - head.length;
        head += text.slice(0, room);
        text = text.slice(room);
      }
      tail += text;
      if (tail.length > TAIL) {
        dropped += tail.length - TAIL;
        tail = tail.slice(-TAIL);
      }
    };
    let status: CommandResult['status'] | null = null;
    const child = spawn(file, args, { cwd: opts.cwd, env: commandEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: !WIN, windowsHide: true });
    const decoders = [new TextDecoder('utf-8'), new TextDecoder('utf-8')];
    child.stdout.on('data', (d: Buffer) => take(decoders[0].decode(d, { stream: true })));
    child.stderr.on('data', (d: Buffer) => take(decoders[1].decode(d, { stream: true })));
    const stop = (why: 'timeout' | 'stopped') => {
      if (status) return;
      status = why;
      if (child.pid) killTree(child.pid);
    };
    const timer = setTimeout(() => stop('timeout'), opts.timeoutMs);
    const onAbort = () => stop('stopped');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    const finish = (code: number | null, err?: Error) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) take(`\n${err.message}\n`);
      const output = dropped ? `${head}\n…（中间省略了 ${dropped} 个字符）…\n${tail}` : head + tail;
      resolve({ exitCode: code, output, status: status ?? (code === 0 ? 'done' : 'failed'), durationMs: Date.now() - started });
    };
    child.on('error', (e) => finish(null, e));
    child.on('close', (code) => finish(code));
  });
}

// ---------- 「自动」审批下可以直接执行的命令 ----------

const SAFE = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'rg', 'tree', 'file', 'stat', 'du', 'df', 'which', 'whereis', 'type',
  'echo', 'date', 'whoami', 'uname', 'basename', 'dirname', 'realpath', 'sort', 'uniq', 'cut', 'diff', 'cmp', 'nl',
  'md5', 'md5sum', 'shasum', 'sha1sum', 'sha256sum', 'find', 'where', 'findstr',
  // PowerShell
  'get-childitem', 'gci', 'dir', 'get-content', 'gc', 'get-location', 'gl', 'select-string', 'sls', 'get-item', 'gi',
  'measure-object', 'test-path', 'resolve-path', 'get-filehash', 'get-command',
]);
const SAFE_GIT = new Set(['status', 'diff', 'log', 'show', 'blame', 'ls-files', 'rev-parse', 'describe', 'shortlog', 'grep', 'whatchanged']);
/** 会写文件或执行别的命令的参数 */
const RISKY_ARGS: Record<string, RegExp> = {
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)$/,
  sort: /^(-o|--output)/,
  git: /^--(output|ext-diff)/,
};
const risky = (prog: string, args: string[]) => !!RISKY_ARGS[prog] && args.some((a) => RISKY_ARGS[prog].test(a));

/** 简单按空白拆参数，认引号 */
export function splitArgs(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let any = false;
  for (const c of cmd) {
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") { quote = c; any = true; }
    else if (/\s/.test(c)) { if (cur || any) out.push(cur); cur = ''; any = false; }
    else cur += c;
  }
  if (cur || any) out.push(cur);
  return out;
}

/** 提到存密码、密钥、浏览器数据的位置的命令（cat .ssh/id_rsa 之类），只读也要先问 */
const SENSITIVE = /(^|[\s'"\\/=])\.(ssh|gnupg|aws|azure|kube|docker|netrc|git-credentials|npmrc|pypirc)\b|\.config[\\/](gh|gcloud)\b|keychains?\b|cookies|credentials|login data|user data|\bid_(rsa|ed25519|ecdsa|dsa)\b|\.(pem|p12|pfx|key)\b|\.env\b/i;

/**
 * 只读、只看文件夹里面的命令：ls、cat、grep、git status / diff / log 之类，以及「程序 --version」。
 * 带管道、重定向、分号、变量展开的，涉及文件夹以外路径（绝对路径、~、..）的，一律不算。
 */
export function isSafeCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd || /[;&|<>`$\n\r(){}]/.test(cmd)) return false;
  if (SENSITIVE.test(cmd)) return false;
  const args = splitArgs(cmd);
  if (!args.length) return false;
  if (args.some((a) => /^(\/|~|[A-Za-z]:[\\/]|\\\\)/.test(a) || /(^|[\\/])\.\.([\\/]|$)/.test(a))) return false;
  const prog = args[0].toLowerCase().replace(/\.exe$/, '');
  if (/[\\/]/.test(prog)) return false;
  if (args.length === 2 && ['--version', '-v', '-V', 'version'].includes(args[1])) return true;
  if (prog === 'git') {
    const sub = args[1]?.toLowerCase();
    if (!sub) return false;
    if (risky('git', args.slice(2))) return false;
    if (SAFE_GIT.has(sub)) return true;
    const rest = args.slice(2);
    if (sub === 'branch') return rest.every((a) => ['-a', '-r', '-v', '-vv', '--list', '--all', '--show-current'].includes(a));
    if (sub === 'remote') return rest.every((a) => a === '-v');
    if (sub === 'stash') return rest[0] === 'list';
    if (sub === 'tag') return rest.length === 0 || rest.every((a) => a === '-l' || a === '--list');
    return false;
  }
  if (!SAFE.has(prog)) return false;
  return !risky(prog, args.slice(1));
}

/** 「本次对话内不再询问」记住的范围：命令开头的程序和子命令，比如 npm test、git commit、python */
export function commandPrefix(command: string): string {
  const args = splitArgs(command.trim());
  const first = args[0] ?? '';
  const second = args[1];
  return second && /^[a-z][\w:-]*$/i.test(second) ? `${first} ${second}` : first;
}

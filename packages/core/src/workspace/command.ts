// 在工作文件夹里执行命令：macOS 用用户的 shell，Windows 用 PowerShell。
// 不能交互（没有输入）、有超时、点停止会连子进程一起结束；输出边跑边推给界面，交给模型的部分掐头去尾控制长度。
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { shellPath } from '../shell-env.ts';
import { wrapSandboxedProgram, type SandboxOptions } from './sandbox.ts';

const WIN = process.platform === 'win32';
/** 交给模型的输出：保留开头和结尾 */
const HEAD = 6_000;
const TAIL = 18_000;
/** 落盘的完整命令日志最多保留最近多少份 */
const MAX_SPILL_FILES = 50;

export type CommandResult = {
  exitCode: number | null;
  /** 给模型看的输出（太长时中间省略；若配置了 spillDir 会附上完整日志路径） */
  output: string;
  status: 'done' | 'failed' | 'timeout' | 'stopped';
  durationMs: number;
  /** 本次命令是否在 OS 级沙箱中执行 */
  sandboxed?: boolean;
  /** 超长输出自动落盘后的完整日志绝对路径 */
  spillPath?: string;
  /** 原始总行数（仅超长落盘时提供） */
  totalLines?: number;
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

/** 这个进程派生出来的所有后代（按父进程号往下找），包括自己另开了进程组、脱离了 Kaze 的那些 */
function descendants(pid: number): number[] {
  try {
    const children = new Map<number, number[]>();
    for (const line of execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf-8', timeout: 3_000 }).split('\n')) {
      const [c, p] = line.trim().split(/\s+/).map(Number);
      if (c && p) children.set(p, [...(children.get(p) ?? []), c]);
    }
    const out: number[] = [];
    const queue = [pid];
    while (queue.length) for (const c of children.get(queue.shift()!) ?? []) { out.push(c); queue.push(c); }
    return out;
  } catch {
    return [];
  }
}

/**
 * 结束命令和它派生的所有程序。只杀进程组不够：开发服务器、数据库之类常会自己另开会话脱离出去，
 * 杀不到就会一直跑着，还占着输出管道让命令永远「没结束」。
 */
export function killTree(pid: number) {
  if (WIN) {
    try { spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* 已经退出了 */ }
    return;
  }
  const kids = descendants(pid);
  for (const target of [-pid, pid, ...kids.flatMap((k) => [-k, k])]) {
    try { process.kill(target, 'SIGKILL'); } catch { /* 已经退出了，或不是进程组 */ }
  }
}

/** 清理超出的旧命令日志，只保留最近 MAX_SPILL_FILES 份 */
function pruneSpillLogs(dir: string) {
  try {
    const entries = readdirSync(dir)
      .filter((f) => f.endsWith('.log'))
      .map((f) => {
        const full = join(dir, f);
        try { return { full, mtime: statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter((x): x is { full: string; mtime: number } => !!x)
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(MAX_SPILL_FILES)) {
      try { unlinkSync(old.full); } catch { /* ignore */ }
    }
  } catch {
    // 清理失败不影响命令执行
  }
}

/** 命令本身退出、或被停止之后，最多再等这么久输出管道关闭：后台程序占着管道时不能一直等下去 */
const DRAIN_MS = 1_500;

export function runCommand(opts: {
  command: string; cwd: string; timeoutMs: number; signal?: AbortSignal;
  /** 新输出（已解码的文字），界面实时显示 */
  onOutput?: (text: string) => void;
  /** 不用 shell，直接跑这个程序（连服务器时是 ssh） */
  program?: { file: string; args: string[]; env?: NodeJS.ProcessEnv };
  /** 从标准输入喂给程序的内容（文字，或者一个文件流：往服务器上传文件时）；不给就没有输入 */
  input?: string | Readable;
  /** 标准输出原样写进这里、不当成文字（从服务器下载文件时）；这时 output 里只有错误输出 */
  stdout?: Writable;
  /** 超时或被停止时，除了结束本地进程还要做的事（连服务器时：把服务器上的那条命令也结束掉） */
  onStop?: () => void;
  /** 超长输出落盘目录（不传则只截断不落盘） */
  spillDir?: string;
  /** 启用 OS 级命令沙箱（不传则直接执行） */
  sandbox?: SandboxOptions;
}): Promise<CommandResult> {
  const started = Date.now();
  const baseProg = opts.program ?? shellFor(opts.command);
  const wrapped = opts.sandbox && !opts.program
    ? wrapSandboxedProgram({ file: baseProg.file, args: baseProg.args }, opts.sandbox)
    : { program: { file: baseProg.file, args: baseProg.args }, cleanup: () => {}, sandboxed: false };
  const { file, args } = wrapped.program;
  return new Promise((resolve) => {
    let head = '';
    let tail = '';
    let dropped = 0;
    let totalLines = 1;
    let spillPath: string | undefined;
    let spillStream: WriteStream | undefined;

    const openSpill = () => {
      if (spillStream || !opts.spillDir) return;
      try {
        mkdirSync(opts.spillDir, { recursive: true });
        spillPath = join(opts.spillDir, `cmd-${Date.now()}-${randomUUID().slice(0, 6)}.log`);
        spillStream = createWriteStream(spillPath, { flags: 'w' });
        spillStream.on('error', () => { spillStream = undefined; spillPath = undefined; });
        spillStream.write(head);
        spillStream.write(tail);
      } catch {
        spillStream = undefined;
        spillPath = undefined;
      }
    };

    const take = (text: string) => {
      if (closed) return;
      opts.onOutput?.(text);
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) totalLines++;
      if (spillStream) spillStream.write(text);
      let rest = text;
      if (head.length < HEAD) {
        const room = HEAD - head.length;
        head += rest.slice(0, room);
        rest = rest.slice(room);
      }
      tail += rest;
      if (tail.length > TAIL) {
        if (!spillStream && opts.spillDir) {
          // 第一次发生截断时，把已经收到的 head + tail（含本次 rest）整体落盘，后续增量直接追加
          openSpill();
        }
        dropped += tail.length - TAIL;
        tail = tail.slice(-TAIL);
      }
    };
    let status: CommandResult['status'] | null = null;
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.program?.env ?? commandEnv(), stdio: [opts.input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'], detached: !WIN, windowsHide: true });
    if (typeof opts.input === 'string') {
      child.stdin!.on('error', () => { /* 对方提前退出，没读完 */ });
      child.stdin!.end(opts.input);
    } else if (opts.input) {
      // 文件流：对方提前退出就不再读；文件读出错就结束输入（读错的原因由传进来的一方自己记）
      const src = opts.input;
      child.stdin!.on('error', () => src.destroy());
      src.on('error', () => child.stdin!.end());
      src.pipe(child.stdin!);
    }
    const decoders = [new TextDecoder('utf-8'), new TextDecoder('utf-8')];
    if (opts.stdout) child.stdout!.pipe(opts.stdout);
    else child.stdout!.on('data', (d: Buffer) => take(decoders[0].decode(d, { stream: true })));
    child.stderr!.on('data', (d: Buffer) => take(decoders[1].decode(d, { stream: true })));
    let finished = false;
    /** 结果交出去之后，后台程序再有输出也不要了 */
    let closed = false;
    let drain: NodeJS.Timeout | undefined;
    // 退出了（或被停止了）但管道迟迟不关：多半是留下的后台程序占着，不再等它
    const waitDrain = (code: number | null) => {
      if (!drain) drain = setTimeout(() => finish(code, undefined, true), DRAIN_MS);
    };
    const stop = (why: 'timeout' | 'stopped') => {
      if (status) return;
      status = why;
      opts.onStop?.();
      if (child.pid) killTree(child.pid);
      waitDrain(null);
    };
    const timer = setTimeout(() => stop('timeout'), opts.timeoutMs);
    const onAbort = () => stop('stopped');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (opts.signal?.aborted) onAbort();
    function finish(code: number | null, err?: Error, lingering = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(drain);
      opts.signal?.removeEventListener('abort', onAbort);
      if (err) take(`\n${err.message}\n`);
      if (lingering) {
        if (status === null) take('\n（命令已经结束，但它在后台启动的程序还在运行，之后的输出不再显示）\n');
        child.stdout!.destroy();
        child.stderr!.destroy();
      }
      closed = true;
      wrapped.cleanup();
      const emitResult = () => {
        if (spillPath && opts.spillDir) pruneSpillLogs(opts.spillDir);
        const spillHint = spillPath
          ? `\n（完整输出共 ${totalLines} 行，已保存到 ${spillPath}，可用 read_file 分段查阅）`
          : '';
        const output = dropped
          ? `${head}\n…（中间省略了 ${dropped} 个字符${spillHint}）…\n${tail}`
          : head + tail;
        resolve({
          exitCode: code,
          output,
          status: status ?? (code === 0 ? 'done' : 'failed'),
          durationMs: Date.now() - started,
          ...(wrapped.sandboxed ? { sandboxed: true } : {}),
          ...(spillPath ? { spillPath, totalLines } : {}),
        });
      };
      if (spillStream) spillStream.end(emitResult);
      else emitResult();
    }
    child.on('error', (e) => finish(null, e));
    child.on('exit', (code) => waitDrain(code));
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

// ---------- 「替我审批」下一定要问用户的命令 ----------

/** 拆成一个个词，同时记下每个词是不是命令开头（分号、&&、管道、$( 之后） */
function commandWords(cmd: string): { word: string; head: boolean }[] {
  const out: { word: string; head: boolean }[] = [];
  let cur = '';
  let quote: string | null = null;
  let head = true;
  const push = () => {
    if (cur) out.push({ word: cur, head });
    if (cur) head = false;
    cur = '';
  };
  for (const c of cmd) {
    if (quote) {
      if (c === quote) quote = null;
      else cur += c;
    } else if (c === '"' || c === "'") quote = c;
    else if (/[;&|\n\r(`{}]/.test(c)) { push(); head = true; }
    else if (/\s/.test(c) || c === ')') push();
    else cur += c;
  }
  push();
  return out;
}

/** 写在命令前面、本身不干活的（sudo 另算） */
const WRAPPERS = new Set(['env', 'nohup', 'time', 'command', 'exec', 'nice', 'xargs', 'builtin', 'caffeinate', 'timeout', 'stdbuf']);

const DANGER: [RegExp, string][] = [
  [/^(sudo|su|doas|runas)$/, '要用管理员权限'],
  [/^(rm|rmdir|unlink|shred|srm|trash|del|erase|rd|remove-item|ri|rimraf|clear-content|clear-recyclebin)$/, '会删除文件'],
  [/^(mkfs.*|dd|diskutil|fdisk|gdisk|parted|newfs.*|format|format-volume|clear-disk|initialize-disk|asr|bless|tmutil)$/, '会动磁盘'],
  [/^(shutdown|reboot|halt|poweroff|stop-computer|restart-computer|logout)$/, '会关机或重启'],
  [/^(kill|killall|pkill|taskkill|stop-process|spps|launchctl|systemctl|service|sc|schtasks|crontab|at)$/, '会结束程序或改开机启动、定时任务'],
  [/^(defaults|osascript|security|csrutil|spctl|pmset|networksetup|scutil|nvram|systemsetup|dscl|profiles|tccutil|reg|set-itemproperty|new-itemproperty|remove-itemproperty|set-executionpolicy|bcdedit|netsh|setx)$/, '会改系统设置'],
  [/^(chown|chgrp|chflags|icacls|takeown|cacls|set-acl)$/, '会改文件权限'],
  [/^(ssh|scp|sftp|ftp|rsync|nc|ncat|netcat|telnet|socat|send-mailmessage|mail|sendmail)$/, '会连接别的电脑或往外发东西'],
  [/^(eval|iex|invoke-expression|source)$/, '会把一段文字当命令执行'],
];

/**
 * 「替我审批」时一定要问用户的命令，返回原因；判断不出危险返回 null（再交给小模型看）。
 * 规则只管明显危险的：删除、管理员权限、改系统、连别的电脑、往网上发数据、推送发布、碰密钥等。
 */
export function dangerousCommand(command: string): string | null {
  const cmd = command.trim();
  if (SENSITIVE.test(cmd)) return '涉及存密码、密钥或浏览器数据的地方';
  // 下载下来直接运行：curl … | sh、iwr … | iex
  if (/\b(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[\s\S]*\|\s*(sudo\s+)?(sh|bash|zsh|dash|fish|python3?|node|perl|ruby|iex|invoke-expression|pwsh|powershell)\b/i.test(cmd)) return '会下载一段程序直接运行';
  // 改终端、系统的配置文件
  if (/(>|\btee\b|sed\s+-i)[^\n]*(\.(zshrc|zprofile|bashrc|bash_profile|profile|zshenv)\b|\/etc\/|\/Library\/|hosts\b)/i.test(cmd)) return '会改终端或系统的配置文件';
  const words = commandWords(cmd);
  for (let i = 0; i < words.length; i++) {
    if (!words[i].head) continue;
    let j = i;
    let prog = '';
    // 跳过 env A=1、nohup、xargs 之类，找到真正执行的程序
    while (j < words.length) {
      const w = words[j].word;
      const name = w.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
      if (/^[A-Za-z_]\w*=/.test(w) || WRAPPERS.has(name) || (j > i && w.startsWith('-'))) { j++; continue; }
      prog = name;
      break;
    }
    if (!prog) continue;
    const rest: string[] = [];
    for (let k = j + 1; k < words.length && !words[k].head; k++) rest.push(words[k].word);
    for (const [re, why] of DANGER) if (re.test(prog)) return why;
    const has = (re: RegExp) => rest.some((a) => re.test(a));
    switch (prog) {
      case 'find':
        if (has(/^-(delete|exec|execdir|ok|okdir)$/)) return '会批量删除或处理文件';
        break;
      case 'chmod':
      case 'xattr':
        if (has(/^-\w*[rR]/)) return '会批量改文件权限';
        break;
      case 'git':
        if (rest[0] === 'push') return '会把代码推送到网上';
        if (rest[0] === 'reset' && has(/^--hard$/)) return '会丢掉 git 里没提交的改动';
        if (rest[0] === 'clean' || (rest[0] === 'checkout' && has(/^(--|\.)$/)) || rest[0] === 'restore') return '会丢掉 git 里没提交的改动';
        if (rest[0] === 'branch' && has(/^(-d|-D|--delete)$/)) return '会删除 git 分支';
        if (rest[0] === 'stash' && (rest[1] === 'drop' || rest[1] === 'clear')) return '会丢掉 git 里存起来的改动';
        if (rest[0] === 'filter-branch' || rest[0] === 'filter-repo' || (rest[0] === 'tag' && has(/^-d$|^--delete$/))) return '会改写 git 历史';
        break;
      case 'gh':
        if (has(/^(create|delete|merge|close|edit|comment|upload|publish|transfer|archive|rename|--method|-X|-f|-F|--field|--raw-field)$/)) return '会在 GitHub 上做改动';
        break;
      case 'npm':
      case 'pnpm':
      case 'yarn':
      case 'bun':
        if (rest[0] === 'publish' || rest[0] === 'unpublish' || rest[0] === 'deprecate') return '会发布到网上';
        if (has(/^(-g|--global)$/) || rest[0] === 'global') return '会给整台电脑装或卸软件';
        break;
      case 'cargo':
      case 'twine':
      case 'gem':
      case 'pod':
        if (has(/^(publish|upload|push|trunk)$/)) return '会发布到网上';
        break;
      case 'brew':
      case 'port':
      case 'apt':
      case 'apt-get':
      case 'yum':
      case 'dnf':
      case 'winget':
      case 'choco':
      case 'scoop':
      case 'mas':
        if (has(/^(install|uninstall|remove|reinstall|upgrade|purge|autoremove|untap|tap|cleanup)$/)) return '会给整台电脑装或卸软件';
        break;
      case 'pip':
      case 'pip3':
        if (rest[0] === 'uninstall') return '会卸载软件';
        break;
      case 'curl':
        if (has(/^(-d|--data.*|-F|--form.*|-T|--upload-file|--json|-X(POST|PUT|PATCH|DELETE))$/) || rest.some((a, k) => (a === '-X' || a === '--request') && /^(post|put|patch|delete)$/i.test(rest[k + 1] ?? ''))) return '会往网上发送数据';
        break;
      case 'wget':
        if (has(/^--(post|body|method)/)) return '会往网上发送数据';
        break;
      case 'invoke-webrequest':
      case 'invoke-restmethod':
      case 'iwr':
      case 'irm':
        if (has(/^-(body|infile|method)$/i)) return '会往网上发送数据';
        break;
      case 'docker':
      case 'podman':
        if (has(/^(rm|rmi|prune|push|kill|stop|down)$/)) return '会删除或停止容器，或推送镜像';
        break;
    }
  }
  return null;
}

/** 仅用于绑定项目、已启用 OS 沙箱的自动审批。管道各段逐个验证，不据此确认测试通过。 */
export function isReadSequence(command: string): boolean {
  if (command.length > 1024 || /[^\x20-\x7e]|[<>$\x60\\(){}!#*?~]/.test(command) || SENSITIVE.test(command)) return false;
  const parts = command.split(/&&|;|\|/);
  if (parts.length < 2 || parts.length > 8) return false;
  const flags: Record<string, RegExp> = {
    ls: /^-[alAFh1]+$/, cat: /^-[AbensTtvE]+$/, wc: /^-[clmw]+$/,
    head: /^-(?:[cn]?\d+|[cn])$/, tail: /^-(?:[cn]?\d+|[cn])$/,
    od: /^-[cxb]+$/, xxd: /^-[pg]$/, pwd: /^-[LP]$/,
  };
  return parts.every(raw => {
    const cmd = raw.trim();
    if (/^echo +(["']?)[A-Za-z0-9 _.-]+\1$/.test(cmd)) return true;
    if (!/^[\w. /-]+$/.test(cmd)) return false;
    const [name, ...args] = cmd.split(/ +/);
    if (!Object.hasOwn(flags, name)) return false;
    if (args.some(arg => arg.startsWith('-') ? !flags[name].test(arg) :
      arg.startsWith('/') || arg.split('/').some(seg => !seg || seg === '..' || seg === '.git'))) return false;
    // xxd 的第二个位置参数是输出文件。
    // 文件名后的 -p 等也可能被当成输出文件，保守地只接受前置选项。
    return name !== 'xxd' || /^xxd(?: -p)*(?: -g \d+)?(?: [\w./][\w./-]*)?$/.test(cmd);
  });
}

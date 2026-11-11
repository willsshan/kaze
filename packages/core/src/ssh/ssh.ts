// 用电脑自带的 ssh 连服务器：读电脑上的 SSH 配置（~/.ssh/config）列出能连的服务器，
// 第一次连接先取服务器的身份指纹给用户核对，之后只认核对过的那一个；执行命令、读写文件、在电脑和服务器之间传文件、停止。
// 连接时关掉所有转发（钥匙转发、端口转发、X11），也不复用别的连接；Kaze 不读用户的私钥文件，登录交给 ssh 自己（指定了密钥文件的也只把位置告诉 ssh）。
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Writable, type Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { commandEnv, runCommand, type CommandResult } from '../workspace/command.ts';
import { ServerError, type Servers, type ServerInfo } from './servers.ts';

const WIN = process.platform === 'win32';

/** 怎么连：电脑 SSH 配置里的 Host 名，或者手填的地址 */
export type SshTarget = { alias: string | null; host: string; user: string; port: number };

/** 单引号括起来给 shell 用 */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** 服务器上的路径给 shell 用：~/ 开头的要让 shell 展开成主目录 */
export const rq = (p: string) => (p === '~' ? '"$HOME"' : p.startsWith('~/') ? `"$HOME"/${shq(p.slice(2))}` : shq(p));

/** 测试时用别的 SSH 配置文件；平时就是 ssh 默认读的 ~/.ssh/config */
const configFile = () => process.env.KAZE_SSH_CONFIG ?? null;
const configArgs = () => (configFile() ? ['-F', configFile()!] : []);

function run(file: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: opts.timeout ?? 20_000, env: opts.env ?? commandEnv(), windowsHide: true, maxBuffer: 4_000_000 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) || (err && code === null ? err.message : '') });
    });
  });
}

/**
 * ssh 自己出错时（不是命令的输出）换成用户看得懂的话；看不出是什么就返回 null。
 * login：这台服务器怎么登录的，登录被拒时说得具体些
 */
export function explainSshError(text: string, login?: { hasPassword: boolean; keyFile: string | null }): string | null {
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED|host key for .* has changed/i.test(text)) {
    return '服务器的身份指纹和添加时核对的不一样，Kaze 已经拦下，没有连接。如果你刚重装过服务器，到「服务器」里点「编辑」重新核对指纹；如果没有，可能有人在冒充这台服务器，先别连。';
  }
  if (/Host key verification failed|No .* host key is known/i.test(text)) {
    return 'Kaze 没找到这台服务器添加时核对过的身份指纹，为了安全没有连接（这是 Kaze 这边的问题，不代表服务器有问题）。到「服务器」里点「编辑」重新核对一次指纹。';
  }
  if (/UNPROTECTED PRIVATE KEY FILE|Load key .*: bad permissions/i.test(text)) return '密钥文件的权限太宽，ssh 不肯用它：要改成只有你自己能读（macOS、Linux 上是 chmod 600 这个文件）。';
  if (/Load key .*: invalid format/i.test(text)) return '密钥文件 ssh 认不出来：可能不是私钥文件，或者是 PuTTY 的 .ppk 格式（要先用 PuTTYgen 导出成 OpenSSH 格式）。';
  if (/Permission denied|Authentication failed|Too many authentication failures/i.test(text)) {
    if (login?.hasPassword) return '登录被服务器拒绝：用户名或密码不对，或者服务器不允许用密码登录。';
    if (login?.keyFile) return '登录被服务器拒绝：服务器不认这个密钥（它的公钥要在服务器的 ~/.ssh/authorized_keys 里），或者用户名不对。密钥设了密码的话，检查密钥密码有没有填对。';
    if (login) return '登录被服务器拒绝：这台电脑上默认的密钥服务器都不认，或者用户名不对。可以指定一个密钥文件，或者改用密码登录。';
    return '登录被服务器拒绝：用户名、密码或密钥不对，或者服务器不允许这种登录方式。';
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(text)) return '找不到这个服务器地址，检查一下地址有没有写错。';
  if (/Connection timed out|Operation timed out|No route to host|Network is unreachable|timed out during banner/i.test(text)) return '连不上服务器（超时）：检查网络、服务器是否开着、防火墙有没有放行 SSH 端口。';
  if (/Connection refused/i.test(text)) return '服务器拒绝连接：SSH 服务可能没开，或者端口不对。';
  if (/Connection (closed|reset)|kex_exchange_identification|Broken pipe/i.test(text)) return '连接被服务器断开了，稍后再试。';
  if (/is not recognized|command not found|ENOENT/i.test(text)) return '这台电脑上没有找到 ssh 程序。Windows 在「设置 → 系统 → 可选功能」里添加「OpenSSH 客户端」。';
  return null;
}

// ---------- 电脑上的 SSH 配置 ----------

/** ~/.ssh/config 里写了的服务器（Host 名里没有通配符的），解析出实际的地址、用户、端口 */
export async function sshConfigHosts(): Promise<SshTarget[]> {
  const file = configFile() ?? join(homedir(), '.ssh', 'config');
  if (!existsSync(file)) return [];
  const names = new Set<string>();
  for (const line of readFileSync(file, 'utf-8').split(/\r?\n/)) {
    const m = /^\s*Host\s+(.+)$/i.exec(line);
    if (!m) continue;
    for (const n of m[1].split(/\s+/)) if (n && !/[*?!]/.test(n)) names.add(n);
  }
  const out: SshTarget[] = [];
  for (const alias of [...names].slice(0, 50)) {
    const r = await resolveAlias(alias);
    if (r) out.push(r);
  }
  return out;
}

/** 用 ssh -G 算出某个 Host 名最终连到哪里 */
export async function resolveAlias(alias: string): Promise<SshTarget | null> {
  if (!/^[\w.@:-]+$/.test(alias) || alias.startsWith('-')) return null;
  const r = await run('ssh', [...configArgs(), '-G', alias], { timeout: 5_000 });
  if (r.code !== 0) return null;
  const get = (k: string) => new RegExp(`^${k} (.+)$`, 'mi').exec(r.stdout)?.[1]?.trim();
  return { alias, host: get('hostname') ?? alias, user: get('user') ?? '', port: Number(get('port') ?? 22) || 22 };
}

// ---------- 连接参数 ----------

/** 每次连接都带的安全设置：只认 Kaze 核对过的指纹，关掉一切转发，不复用别的连接 */
function baseOptions(knownHosts: string, keyAlias: string): string[] {
  const o = {
    StrictHostKeyChecking: 'yes', UserKnownHostsFile: knownHosts, GlobalKnownHostsFile: knownHosts, HostKeyAlias: keyAlias, CheckHostIP: 'no', UpdateHostKeys: 'no',
    ForwardAgent: 'no', ForwardX11: 'no', ClearAllForwardings: 'yes', PermitLocalCommand: 'no', RemoteCommand: 'none', RequestTTY: 'no',
    ControlMaster: 'no', ControlPath: 'none', ConnectTimeout: '15', ServerAliveInterval: '15', ServerAliveCountMax: '3', LogLevel: 'ERROR',
    // 不把本地的环境变量（里面有密码）带到服务器上，哪怕用户的 SSH 配置里写了 SendEnv
    SendEnv: '-*',
  };
  return ['-T', ...configArgs(), ...Object.entries(o).flatMap(([k, v]) => sshOption(k, v))];
}

/**
 * 一个 -o 选项。值里有空格时要加引号：macOS 的数据目录是「Application Support」，
 * 不加引号 ssh 会把路径拆成两个，找不到核对过的指纹，就当成指纹不对拒绝连接。
 */
export const sshOption = (k: string, v: string) => ['-o', /\s/.test(v) ? `${k}="${v.replace(/"/g, '')}"` : `${k}=${v}`];

const destination = (t: SshTarget) => (t.alias ? [t.alias] : ['-p', String(t.port), '-l', t.user, t.host]);

/** 输密码用的小脚本：ssh 问密码时运行它，它把环境变量里的密码交给 ssh。密码不落盘 */
function askpass(dir: string): string {
  const file = join(dir, WIN ? 'askpass.cmd' : 'askpass.sh');
  const body = WIN ? '@echo off\r\nsetlocal EnableDelayedExpansion\r\necho(!KAZE_SSH_PASSWORD!\r\n' : '#!/bin/sh\nprintf \'%s\\n\' "$KAZE_SSH_PASSWORD"\n';
  if (!existsSync(file) || readFileSync(file, 'utf-8') !== body) writeFileSync(file, body, { mode: 0o700 });
  if (!WIN) chmodSync(file, 0o700);
  return file;
}

/**
 * 怎么登录：有密码用密码；指定了密钥文件就只用它（设了密码的，密码经过 askpass 交给 ssh）；
 * 都没有就用电脑默认的密钥。绝不弹出输入提示
 */
export function authOptions(dir: string, a: { password: string | null; keyFile: string | null; keyPass: string | null }): { args: string[]; env: NodeJS.ProcessEnv } {
  const env = commandEnv();
  const ask = (secret: string) => ({ SSH_ASKPASS: askpass(dir), SSH_ASKPASS_REQUIRE: 'force', DISPLAY: env.DISPLAY ?? 'kaze:0', KAZE_SSH_PASSWORD: secret });
  if (a.password) {
    return {
      args: ['-o', 'BatchMode=no', '-o', 'NumberOfPasswordPrompts=1', '-o', 'PreferredAuthentications=publickey,keyboard-interactive,password'],
      env: { ...env, ...ask(a.password) },
    };
  }
  if (!a.keyFile) return { args: ['-o', 'BatchMode=yes'], env };
  // 只用这一个密钥、只用密钥登录：密钥的密码不会被当成登录密码发给服务器。路径里的 % 是 ssh 的占位符，要写两个
  const key = ['-i', a.keyFile.replace(/%/g, '%%'), '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey'];
  if (!a.keyPass) return { args: [...key, '-o', 'BatchMode=yes'], env };
  return { args: [...key, '-o', 'BatchMode=no', '-o', 'NumberOfPasswordPrompts=1'], env: { ...env, ...ask(a.keyPass) } };
}

// ---------- 用户选的密钥文件 ----------

/**
 * 检查用户选的密钥文件，返回完整路径：展开 ~，得是文件、不能是公钥。
 * 权限太宽 ssh 会不肯用（云服务器下载的 .pem 常这样），改成只有自己能读。内容 Kaze 不读，交给 ssh-keygen 认一下格式
 */
export async function checkKeyFile(input: string): Promise<string> {
  let p = input.trim();
  if (p === '~' || /^~[\\/]/.test(p)) p = join(homedir(), p.slice(1));
  if (!isAbsolute(p)) throw new ServerError('密钥文件要写完整的位置，比如 ~/.ssh/id_ed25519，或者点「选择」挑一个');
  if (!existsSync(p)) throw new ServerError(`找不到密钥文件 ${p}`);
  const st = statSync(p);
  if (!st.isFile()) throw new ServerError(`${p} 不是文件`);
  if (/\.pub$/i.test(p)) throw new ServerError('选的是公钥（.pub 结尾），要选同名、不带 .pub 的那个私钥文件');
  if (/\.ppk$/i.test(p)) throw new ServerError('.ppk 是 PuTTY 的密钥格式，ssh 用不了。先用 PuTTYgen 打开它，导出成 OpenSSH 格式（Conversions → Export OpenSSH key）');
  if (st.size > 64 * 1024) throw new ServerError('这个文件太大了，不像是密钥文件');
  if (!WIN && st.mode & 0o077) {
    try {
      chmodSync(p, 0o600);
    } catch {
      // 改不了（不是自己的文件）就算了，连接时会说清楚
    }
  }
  if ((await inspectKey(p)) === 'invalid') throw new ServerError('这个文件不是 SSH 私钥，或者格式 ssh 认不出来。云服务器上下载的密钥一般是 .pem 文件');
  return p;
}

/** 用 ssh-keygen 认一下密钥：能用 / 设了密码 / 不是密钥。电脑上没有 ssh-keygen 就当能用，交给登录时再说 */
export async function inspectKey(file: string): Promise<'ok' | 'encrypted' | 'invalid'> {
  const r = await run('ssh-keygen', ['-y', '-P', '', '-f', file], { timeout: 5_000 });
  if (r.code === 0) return 'ok';
  if (/passphrase/i.test(r.stderr)) return 'encrypted';
  if (/invalid format|not a key file|error in libcrypto/i.test(r.stderr)) return 'invalid';
  return 'ok';
}

// ---------- 第一次连接：取身份指纹 ----------

export type HostKeyScan = {
  /** 「类型 公钥」，核对通过后存下来 */
  hostKey: string;
  keyType: string;
  fingerprint: string;
  /** 和这台电脑以前连接时记下的比：一样 / 不一样 / 以前没连过 */
  known: 'match' | 'mismatch' | 'unknown';
};

/** 公钥的 SHA256 指纹，和 ssh-keygen -l 显示的一样 */
export function fingerprintOf(keyBase64: string): string {
  return `SHA256:${createHash('sha256').update(Buffer.from(keyBase64, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

/**
 * 只做到交换身份为止，不登录（不发密码、不用钥匙），所以连到冒充的服务器也不会泄露什么。
 * 跳板机之类的设置照常生效。
 */
export async function scanHostKey(t: SshTarget): Promise<HostKeyScan> {
  const tmp = mkdtempSync(join(tmpdir(), 'kaze-scan-'));
  const kh = join(tmp, 'known_hosts');
  try {
    const o = {
      StrictHostKeyChecking: 'accept-new', UserKnownHostsFile: kh, GlobalKnownHostsFile: kh, HostKeyAlias: 'kaze-scan', CheckHostIP: 'no', UpdateHostKeys: 'no',
      BatchMode: 'yes', PubkeyAuthentication: 'no', PasswordAuthentication: 'no', KbdInteractiveAuthentication: 'no', GSSAPIAuthentication: 'no',
      HostbasedAuthentication: 'no', ForwardAgent: 'no', ClearAllForwardings: 'yes', RemoteCommand: 'none', RequestTTY: 'no',
      ControlMaster: 'no', ControlPath: 'none', ConnectTimeout: '15', LogLevel: 'ERROR',
    };
    const r = await run('ssh', ['-T', ...configArgs(), ...Object.entries(o).flatMap(([k, v]) => sshOption(k, v)), ...destination(t), 'true'], { timeout: 30_000 });
    const line = existsSync(kh) ? readFileSync(kh, 'utf-8').split('\n').find((l) => l.startsWith('kaze-scan ')) : undefined;
    if (!line) throw new ServerError(explainSshError(r.stderr) ?? `连不上服务器：${r.stderr.trim().split('\n').pop() || '没有回应'}`);
    const [, keyType, key] = line.trim().split(/\s+/);
    return { hostKey: `${keyType} ${key}`, keyType, fingerprint: fingerprintOf(key), known: await knownLocally(t, keyType, key) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** 这台电脑以前（用终端）连过这台服务器的话，对一下指纹 */
async function knownLocally(t: SshTarget, keyType: string, key: string): Promise<HostKeyScan['known']> {
  const file = join(homedir(), '.ssh', 'known_hosts');
  if (!existsSync(file)) return 'unknown';
  const name = t.port === 22 ? t.host : `[${t.host}]:${t.port}`;
  const r = await run('ssh-keygen', ['-F', name, '-f', file], { timeout: 5_000 });
  const keys = r.stdout.split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 3);
  if (!keys.length) return 'unknown';
  const same = keys.filter((p) => p[1] === keyType);
  if (!same.length) return 'unknown';
  return same.some((p) => p[2] === key) ? 'match' : 'mismatch';
}

// ---------- 执行命令 ----------

/** 命令开头先报一下自己的进程号（会话号），停止时按它把整组程序一起结束 */
const PID_MARK = /\x1eKZ:(\d+)\x1e\r?\n?/;

/**
 * 包一层：用 bash（没有就 sh）执行，开头报进程号。sshd 不分配终端时会给命令开一个新会话，
 * 所以这个进程号也是整组程序的组号。标准输出要原样拿走（下载文件）时，进程号报在错误输出里
 */
function wrap(command: string, markOnStderr = false): string {
  const inner = `printf '\\036KZ:%s\\036\\n' "$$"${markOnStderr ? ' >&2' : ''}; export PAGER=cat SYSTEMD_PAGER=cat GIT_PAGER=cat TERM=dumb; ${command}`;
  return `if command -v bash >/dev/null 2>&1; then exec bash -c ${shq(inner)}; else exec sh -c ${shq(inner)}; fi`;
}

export type RemoteResult = CommandResult & {
  /** 没连上服务器（命令没有执行）：原因 */
  connectError?: string;
};

/**
 * 上传之前在服务器上看到的：最终放到哪（完整路径）、那里原来有什么（文件的大小 / 是文件夹 / 没有）、
 * 所在磁盘还剩多少字节（看不出来是 null）、自己能不能写（不能写就要用 sudo）
 */
export type UploadProbe = { path: string; existing: number | 'dir' | null; free: number | null; writable: boolean };

/** 备份文件夹的名字：同一秒里改两次也不能互相覆盖，带上毫秒和一小段随机字符 */
const backupStamp = () => `${new Date().toISOString().replace(/[-:]/g, '').replace('T', '_').replace('.', '_').slice(0, 19)}_${Math.random().toString(36).slice(2, 6)}`;

/** 上传时 sudo、磁盘这类常见的失败换成用户看得懂的话 */
function uploadError(output: string, dir: string): string {
  if (/sudo: .*(password|terminal) is required/i.test(output)) return `服务器上 ${dir} 只有管理员能写，但这台服务器用 sudo 要输密码，Kaze 用不了。换一个自己能写的位置（比如 ~/ 或 /tmp），或者先在服务器上给这个文件夹开权限`;
  if (/No space left on device/i.test(output)) return '服务器的磁盘满了';
  if (/Permission denied|Operation not permitted/i.test(output)) return `没有权限写 ${dir}`;
  return output.replace(/__KZ_\w+__.*\n?/g, '').trim().slice(0, 300);
}

export class Ssh {
  constructor(private readonly servers: Servers) {}

  /** extra：放在服务器地址前面的参数（ssh 读到地址就不再认参数了） */
  private connection(s: ServerInfo, extra: string[] = []): { args: string[]; env: NodeJS.ProcessEnv } {
    const password = s.hasPassword ? this.servers.password(s.id) : null;
    if (s.hasPassword && !password) throw new ServerError('存的密码解不开了（系统钥匙串换过），到「服务器」里点「编辑」重新填一下密码');
    const keyPass = s.hasKeyPass ? this.servers.keyPass(s.id) : null;
    if (s.hasKeyPass && !keyPass) throw new ServerError('存的密钥密码解不开了（系统钥匙串换过），到「服务器」里点「编辑」重新填一下');
    if (s.keyFile && !existsSync(s.keyFile)) throw new ServerError(`找不到密钥文件 ${s.keyFile}，可能被挪走或删掉了。到「服务器」里点「编辑」重新选一下`);
    const auth = authOptions(this.servers.dir, { password, keyFile: s.keyFile, keyPass });
    return { args: [...baseOptions(this.servers.knownHosts, `kaze-${s.id}`), ...auth.args, ...extra, ...destination(s)], env: auth.env };
  }

  /**
   * 经过这台服务器连另一个地址（比如只在服务器上连得到的数据库）：在本机 127.0.0.1 开一个临时端口，
   * 每来一个连接就起一个 ssh -W 接到服务器上看到的 host:port。只有 Kaze 自己连这个端口，用完 close()。
   * error()：ssh 说了什么（连不上时用它说清楚原因）
   */
  async forward(s: ServerInfo, host: string, port: number): Promise<{ port: number; error: () => string | null; close: () => void }> {
    const { args, env } = this.connection(s, ['-W', `${host.includes(':') ? `[${host}]` : host}:${port}`]);
    const children = new Set<ChildProcess>();
    let stderr = '';
    const server = createServer((sock: Socket) => {
      const child = spawn('ssh', args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      children.add(child);
      child.stderr!.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-4_000); });
      sock.pipe(child.stdin!);
      child.stdout!.pipe(sock);
      const done = () => { sock.destroy(); if (child.exitCode === null) child.kill(); children.delete(child); };
      // ssh 已经退出时再往里写会报 EPIPE：不处理的话整个 Core 会崩
      child.stdin!.on('error', done);
      child.stdout!.on('error', done);
      child.on('exit', () => { sock.end(); children.delete(child); });
      child.on('error', (e) => { stderr += `\n${e.message}`; done(); });
      sock.on('error', done);
      sock.on('close', done);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    return {
      port: (server.address() as { port: number }).port,
      error: () => {
        const t = stderr.trim();
        if (!t) return null;
        const open = /open failed: (?:connect failed: )?(.+)/i.exec(t);
        if (open && /administratively prohibited/i.test(open[1])) return `服务器「${s.name}」不允许转发连接（它的 sshd 设置了 AllowTcpForwarding no），Kaze 没法经过它连数据库`;
        if (open) return `在服务器「${s.name}」上连不到 ${host}:${port}（${open[1].trim()}）：数据库的地址或端口不对，或者数据库没在运行`;
        // 新版 ssh 只说这一句，分不清是哪种
        if (/stdio forwarding failed/i.test(t)) return `经过服务器「${s.name}」连不到 ${host}:${port}：要么服务器不允许转发连接（sshd 设置了 AllowTcpForwarding no），要么从服务器上连不到这个地址（地址、端口不对，或者数据库没在运行）`;
        return explainSshError(t, s) ?? `经过服务器「${s.name}」连不上：${t.split('\n').pop()}`;
      },
      close: () => {
        server.close();
        for (const c of children) c.kill();
        children.clear();
      },
    };
  }

  /** 试连一次：添加服务器时检查能不能登录 */
  async test(s: ServerInfo): Promise<string | null> {
    const r = await this.exec(s, 'echo kaze-ok', { timeoutMs: 30_000 });
    if (r.connectError) return r.connectError;
    return r.output.includes('kaze-ok') ? null : `连上了，但命令没有正常执行：${r.output.trim().slice(0, 200)}`;
  }

  /**
   * 在服务器上执行一条命令。输出边跑边交给 onOutput（去掉了开头的进程号）。
   * 超时或点停止：结束本地的 ssh，再另外连一次把服务器上那一组程序结束掉。
   */
  async exec(s: ServerInfo, command: string, opts: { timeoutMs: number; signal?: AbortSignal; onOutput?: (t: string) => void; input?: string | Readable; stdout?: Writable }): Promise<RemoteResult> {
    const { args, env } = this.connection(s);
    let pid: number | null = null;
    let head = '';
    let seen = false;
    const r = await runCommand({
      command, cwd: homedir(), timeoutMs: opts.timeoutMs, signal: opts.signal, input: opts.input, stdout: opts.stdout,
      program: { file: 'ssh', args: [...args, wrap(command, !!opts.stdout)], env },
      onOutput: (t) => {
        if (seen) { opts.onOutput?.(t); return; }
        // 进程号那一行可能被拆成几块到达，攒齐了再往外交
        head += t;
        const m = PID_MARK.exec(head);
        if (m) {
          seen = true;
          pid = Number(m[1]);
          const rest = head.slice(0, m.index) + head.slice(m.index + m[0].length);
          head = '';
          if (rest) opts.onOutput?.(rest);
        } else if (head.length > 4_000) {
          seen = true;
          opts.onOutput?.(head);
        }
      },
      onStop: () => { if (pid) this.kill(s, pid); },
    });
    const output = r.output.replace(PID_MARK, '');
    // 没看到进程号又是 255：ssh 自己没连上，命令没有执行
    if (!PID_MARK.test(r.output) && (r.exitCode === 255 || r.exitCode === null) && r.status !== 'stopped' && r.status !== 'timeout') {
      return { ...r, output, connectError: explainSshError(output, s) ?? `连不上服务器：${output.trim().split('\n').pop() || '没有回应'}` };
    }
    return { ...r, output };
  }

  /** 结束服务器上那一组程序（命令用 sudo 跑的也试着结束） */
  private kill(s: ServerInfo, pid: number) {
    try {
      const { args, env } = this.connection(s);
      const script = `for sig in TERM KILL; do kill -$sig -- -${pid} 2>/dev/null; sudo -n kill -$sig -- -${pid} 2>/dev/null; pkill -$sig -s ${pid} 2>/dev/null; sleep 1; done; true`;
      const child = spawn('ssh', [...args, script], { env, stdio: 'ignore', windowsHide: true });
      const t = setTimeout(() => child.kill('SIGKILL'), 20_000);
      child.on('exit', () => clearTimeout(t));
      child.on('error', () => clearTimeout(t));
    } catch {
      // 连不上就算了：本地的 ssh 已经结束，服务器那边命令写输出时也会自己停
    }
  }

  // ---------- 文件 ----------

  /** 读服务器上的文本文件。不存在返回 null */
  async readFile(s: ServerInfo, path: string, sudo: boolean, signal?: AbortSignal): Promise<string | null> {
    const S = sudo ? 'sudo -n ' : '';
    const p = rq(path);
    const script =
      `if ! ${S}test -e ${p}; then echo __KZ_NOFILE__; exit 0; fi; ` +
      `if ! ${S}test -f ${p}; then echo __KZ_NOTFILE__; exit 0; fi; ` +
      `n=$(${S}stat -c %s -- ${p} 2>/dev/null || ${S}wc -c < ${p}); ` +
      `if [ "\${n:-0}" -gt 1048576 ]; then echo "__KZ_TOOBIG__ $n"; exit 0; fi; ` +
      `${S}cat -- ${p} > /dev/null || exit 3; echo __KZ_BEGIN__; ${S}cat -- ${p} | base64; echo __KZ_END__`;
    const r = await this.exec(s, script, { timeoutMs: 60_000, signal });
    if (r.connectError) throw new ServerError(r.connectError);
    if (r.status === 'stopped' || r.status === 'timeout') throw new ServerError(r.status === 'stopped' ? '已停止' : '读文件超时了');
    if (r.output.includes('__KZ_NOFILE__')) return null;
    if (r.output.includes('__KZ_NOTFILE__')) throw new ServerError(`${path} 不是文件（可能是文件夹），用 ls 看里面有什么`);
    const big = /__KZ_TOOBIG__ (\d+)/.exec(r.output);
    if (big) throw new ServerError(`${path} 有 ${(Number(big[1]) / 1024 / 1024).toFixed(1)} MB，太大了。用 tail、grep 之类的命令看需要的部分`);
    const m = /__KZ_BEGIN__\r?\n([\s\S]*?)__KZ_END__/.exec(r.output);
    if (!m) throw new ServerError(`读不了 ${path}：${r.output.trim().slice(0, 300) || `退出码 ${r.exitCode}`}${sudo ? '' : '（没有权限的话可以设 sudo: true）'}`);
    const buf = Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
    if (buf.includes(0)) throw new ServerError(`${path} 是二进制文件，不能当文字读`);
    return buf.toString('utf-8');
  }

  /**
   * 写服务器上的文件；原来有这个文件就先备份到 ~/.kaze-backup/<时间>/，返回备份的位置。
   * content 为 null 表示删掉这个文件（撤销「新建」时用）。内容从标准输入传过去，不受命令长度限制。
   */
  async writeFile(s: ServerInfo, path: string, content: string | null, sudo: boolean, signal?: AbortSignal): Promise<{ backup: string | null }> {
    const S = sudo ? 'sudo -n ' : '';
    const p = rq(path);
    const dir = rq(path.includes('/') ? path.replace(/\/[^/]*$/, '') || '/' : '.');
    const name = shq(path.split('/').pop() || 'file');
    const stamp = backupStamp();
    const backup =
      `if ${S}test -e ${p}; then b="$HOME/.kaze-backup/${stamp}"; mkdir -p "$b" 2>/dev/null || ${S}mkdir -p "$b"; ` +
      `${S}cp -p -- ${p} "$b/"${name} || exit 4; echo "__KZ_BACKUP__ $b/"${name}; fi; `;
    const write = content === null
      ? `${S}rm -f -- ${p} || exit 5; echo __KZ_WROTE__`
      : `${S}mkdir -p -- ${dir} || exit 5; base64 -d | ${S}tee -- ${p} > /dev/null || exit 5; echo __KZ_WROTE__`;
    const r = await this.exec(s, `set -e; ${backup}${write}`, {
      timeoutMs: 60_000, signal, input: content === null ? undefined : `${Buffer.from(content, 'utf-8').toString('base64')}\n`,
    });
    if (r.connectError) throw new ServerError(r.connectError);
    if (!r.output.includes('__KZ_WROTE__')) {
      const why = r.output.replace(/__KZ_BACKUP__.*\n?/g, '').trim().slice(0, 300);
      throw new ServerError(`没有写成：${why || `退出码 ${r.exitCode}`}${sudo ? '' : '（没有权限的话可以设 sudo: true）'}`);
    }
    return { backup: /__KZ_BACKUP__ (.+)/.exec(r.output)?.[1]?.trim() ?? null };
  }
  // ---------- 把电脑上的文件传上去 ----------

  /** 上传之前看一眼（只看不改）。path 是已有的文件夹时放进去、用原来的文件名 name */
  async probeUpload(s: ServerInfo, path: string, name: string, signal?: AbortSignal): Promise<UploadProbe> {
    const script =
      `p=${rq(path)}; if [ -d "$p" ]; then p="\${p%/}/"${shq(name)}; fi; echo "__KZ_PATH__ $p"; ` +
      `if [ -d "$p" ]; then echo __KZ_ISDIR__; elif [ -e "$p" ]; then echo "__KZ_SIZE__ $(stat -c %s -- "$p" 2>/dev/null || wc -c < "$p")"; fi; ` +
      // 要放的文件夹可能还没有：看离它最近的、已经有的上层文件夹
      `d=$(dirname -- "$p"); while [ ! -d "$d" ]; do d=$(dirname -- "$d"); done; ` +
      `echo "__KZ_FREE__ $(df -Pk -- "$d" 2>/dev/null | awk 'NR==2{print $4}')"; if [ -w "$d" ]; then echo __KZ_W__; fi`;
    const r = await this.exec(s, script, { timeoutMs: 30_000, signal });
    if (r.connectError) throw new ServerError(r.connectError);
    if (r.status === 'stopped') throw new ServerError('已停止');
    const at = /__KZ_PATH__ (.+)/.exec(r.output)?.[1];
    if (!at) throw new ServerError(`没法在服务器上查看 ${path}：${r.output.trim().slice(0, 300) || `退出码 ${r.exitCode}`}`);
    const size = /__KZ_SIZE__ *(\d*)/.exec(r.output);
    const free = /__KZ_FREE__ (\d+)/.exec(r.output);
    return {
      path: at, existing: r.output.includes('__KZ_ISDIR__') ? 'dir' : size ? Number(size[1] || 0) : null,
      free: free ? Number(free[1]) * 1024 : null, writable: r.output.includes('__KZ_W__'),
    };
  }

  /**
   * 把电脑上的文件 local 传到服务器的 path（完整路径，probeUpload 给的）。不管多大都是边读边传，不进内存。
   * 先传成同一个文件夹里的临时文件，大小和 SHA-256 跟电脑上的对上了，才换成正式的名字；
   * 原来有同名文件就先备份到 ~/.kaze-backup/<时间>/，新文件沿用它的属主和权限。
   * 停止、出错、核对不上：删掉临时文件，服务器上原来的文件不动。
   */
  async upload(s: ServerInfo, local: string, path: string, opts: { sudo: boolean; signal?: AbortSignal; onProgress?: (sent: number) => void }): Promise<{ status: 'done' | 'stopped'; backup: string | null; durationMs: number }> {
    const started = Date.now();
    const S = opts.sudo ? 'sudo -n ' : '';
    const dir = path.replace(/\/[^/]*$/, '') || '/';
    const name = path.split('/').pop() || 'file';
    const P = shq(path);
    const T = shq(`${dir === '/' ? '' : dir}/.${name}.kaze-upload-${randomBytes(4).toString('hex')}`);
    const size = statSync(local).size;
    const src = createReadStream(local);
    const hash = createHash('sha256');
    let sent = 0;
    let readError: string | null = null;
    src.on('error', (e) => { readError = e.message; });
    src.on('data', (c: string | Buffer) => {
      hash.update(c);
      sent += c.length;
      opts.onProgress?.(sent);
    });
    const receive =
      `${S}mkdir -p -- ${shq(dir)} || exit 5; ${opts.sudo ? `sudo -n tee -- ${T} > /dev/null` : `cat > ${T}`} || exit 5; ` +
      `n=$(stat -c %s -- ${T} 2>/dev/null || wc -c < ${T}); ` +
      `h=$({ sha256sum -- ${T} 2>/dev/null || shasum -a 256 -- ${T} 2>/dev/null; } | cut -d' ' -f1); echo "__KZ_GOT__ $n $h"`;
    // 按每秒 50 KB 的慢网算超时，最少 10 分钟、最多 12 小时；用户随时能停
    const timeoutMs = Math.min(12 * 3600_000, Math.max(10 * 60_000, (size / 50_000) * 1000));
    const r = await this.exec(s, receive, { timeoutMs, signal: opts.signal, input: src });
    src.destroy();
    const fail = async (why: string): Promise<never> => {
      await this.exec(s, `${S}rm -f -- ${T}`, { timeoutMs: 30_000 }).catch(() => null);
      throw new ServerError(why);
    };
    if (r.connectError) throw new ServerError(r.connectError);
    if (r.status === 'stopped') {
      await this.exec(s, `${S}rm -f -- ${T}`, { timeoutMs: 30_000 }).catch(() => null);
      return { status: 'stopped', backup: null, durationMs: Date.now() - started };
    }
    if (r.status === 'timeout') return fail(`传了 ${Math.round(timeoutMs / 60_000)} 分钟还没传完，已经停掉，删掉了传了一半的文件。网络太慢的话可以先压缩再传`);
    if (readError) return fail(`读电脑上的文件出错了：${readError}。服务器上没有留下文件`);
    // 没有 GNU stat 时 wc -c 的结果前面可能带空格
    const got = /__KZ_GOT__ +(\d+) *([0-9a-f]*)/.exec(r.output);
    if (!got) return fail(`没有传成：${uploadError(r.output, dir) || `退出码 ${r.exitCode}`}。服务器上没有留下文件`);
    const digest = hash.digest('hex');
    if (sent !== size) return fail('电脑上的文件在传的过程中变了（可能还在下载或导出），服务器上没有留下文件。等它写完再传');
    if (Number(got[1]) !== sent || (got[2] && got[2] !== digest)) return fail('传到服务器上的文件和电脑上的对不上（可能传的时候网络出了问题），已经删掉，没有放上去。可以再传一次');
    const stamp = backupStamp();
    const B = `"$b/"${shq(name)}`;
    const place =
      // 先备份：同一块磁盘上用硬链接，不占空间；不行再复制一份
      `if [ -e ${P} ]; then b="$HOME/.kaze-backup/${stamp}"; mkdir -p "$b" 2>/dev/null || ${S}mkdir -p "$b"; ` +
      `{ ${S}ln -- ${P} ${B} 2>/dev/null || ${S}cp -p -- ${P} ${B}; } || exit 4; echo "__KZ_BACKUP__ $b/"${shq(name)}; ` +
      `${S}chown --reference=${P} -- ${T} 2>/dev/null; ${S}chmod --reference=${P} -- ${T} 2>/dev/null; fi; ` +
      `${S}mv -f -- ${T} ${P} || exit 5; echo __KZ_PLACED__`;
    const m = await this.exec(s, place, { timeoutMs: 10 * 60_000 });
    if (m.connectError) return fail(m.connectError);
    if (!m.output.includes('__KZ_PLACED__')) return fail(`传上去了，但没能放到 ${path}：${uploadError(m.output, dir) || `退出码 ${m.exitCode}`}。传上去的文件已经删掉，原来的文件没动`);
    return { status: 'done', backup: /__KZ_BACKUP__ (.+)/.exec(m.output)?.[1]?.trim() ?? null, durationMs: Date.now() - started };
  }
  /**
   * 把服务器上的文件 path 下载到电脑上的 local（完整路径）。边下边写，不进内存；先写成同一个文件夹里的临时文件，
   * 服务器那边 cat 完整结束了才换成正式的名字。停止、出错：删掉临时文件。只读服务器，不改服务器上的任何东西。
   * room：电脑上还剩多少字节，知道文件大小时放不下就不下了
   */
  async download(s: ServerInfo, path: string, local: string, opts: { sudo: boolean; signal?: AbortSignal; onProgress?: (got: number, size: number | null) => void; room?: number | null }): Promise<{ status: 'done' | 'stopped'; size: number; durationMs: number }> {
    const started = Date.now();
    const S = opts.sudo ? 'sudo -n ' : '';
    const p = rq(path);
    const tmp = join(dirname(local), `.${basename(local)}.kaze-download-${randomBytes(4).toString('hex')}`);
    const file = createWriteStream(tmp);
    // 写本机文件出错（磁盘满了之类）：停下服务器那边
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    let writeError: string | null = null;
    file.on('error', (e) => { writeError = e.message; ac.abort(); });
    let got = 0;
    let size: number | null = null;
    const sink = new Writable({
      write(chunk: Buffer, _enc, cb) {
        got += chunk.length;
        opts.onProgress?.(got, size);
        if (file.write(chunk)) cb();
        else file.once('drain', () => cb());
      },
      final(cb) { file.end(() => cb()); },
    });
    sink.on('error', () => { /* 停止时管道断开 */ });
    const script =
      `if ! ${S}test -e ${p}; then echo __KZ_NOFILE__ >&2; exit 3; fi; if ! ${S}test -f ${p}; then echo __KZ_NOTFILE__ >&2; exit 3; fi; ` +
      `echo "__KZ_SIZE__ $(${S}stat -c %s -- ${p} 2>/dev/null || ${S}wc -c < ${p})" >&2; ${S}cat -- ${p} || exit 4; echo __KZ_DONE__ >&2`;
    const r = await this.exec(s, script, {
      timeoutMs: 12 * 3600_000, signal: ac.signal, stdout: sink,
      onOutput: (t) => {
        const m = /__KZ_SIZE__ +(\d+)/.exec(t);
        if (!m || size !== null) return;
        size = Number(m[1]);
        opts.onProgress?.(got, size);
        if (opts.room != null && size > opts.room) {
          writeError = `电脑上的磁盘只剩 ${(opts.room / 1024 / 1024).toFixed(0)} MB，放不下 ${(size / 1024 / 1024).toFixed(0)} MB 的文件，先清理出空间`;
          ac.abort();
        }
      },
    });
    opts.signal?.removeEventListener('abort', onAbort);
    if (!sink.writableEnded) sink.end();
    await finished(sink).catch(() => null);
    const fail = (why: string): never => {
      rmSync(tmp, { force: true });
      throw new ServerError(why);
    };
    if (writeError) fail(/^电脑上的磁盘/.test(writeError) ? writeError : `写电脑上的文件出错了：${writeError}`);
    if (r.connectError) fail(r.connectError);
    if (r.status === 'stopped') {
      rmSync(tmp, { force: true });
      return { status: 'stopped', size: got, durationMs: Date.now() - started };
    }
    if (r.status === 'timeout') fail('下载了 12 个小时还没下完，已经停掉，删掉了下了一半的文件');
    if (r.output.includes('__KZ_NOFILE__')) fail(`服务器上没有这个文件：${path}`);
    if (r.output.includes('__KZ_NOTFILE__')) fail(`服务器上的 ${path} 是文件夹，一次只能下载一个文件。可以先在服务器上把它打包成 .tar.gz（那是另一条命令，会单独确认），再下载压缩包`);
    if (!r.output.includes('__KZ_DONE__') || r.exitCode !== 0) {
      const out = r.output.replace(/__KZ_\w+__.*\n?/g, '');
      const why =
        /sudo: .*(password|terminal) is required/i.test(out) ? '这台服务器用 sudo 要输密码，Kaze 用不了' :
        /Permission denied/i.test(out) ? `没有权限读 ${path}${opts.sudo ? '' : '（只有管理员能读的文件可以设 sudo: true）'}` :
        out.trim().slice(0, 300) || `退出码 ${r.exitCode}`;
      fail(`没有下载完：${why}。电脑上没有留下文件`);
    }
    renameSync(tmp, local);
    return { status: 'done', size: got, durationMs: Date.now() - started };
  }
}

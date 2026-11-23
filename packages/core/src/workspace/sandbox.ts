// OS 级命令沙箱：macOS 使用内建 Seatbelt（sandbox-exec），Linux 探测 Bubblewrap（bwrap）。
// 沙箱把写文件严格限制在当前工作文件夹和临时/构建缓存目录内，同时阻止读取密钥、钥匙串与浏览器数据。
import { existsSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { shellPath } from '../shell-env.ts';
import { dangerousCommand, splitArgs } from './command.ts';

export type SandboxKind = 'seatbelt' | 'bwrap' | 'none';

export type SandboxInfo = {
  available: boolean;
  kind: SandboxKind;
  label: string;
  detail: string;
};

export type SandboxOptions = {
  /** 允许写入的工作文件夹根路径 */
  workspaceRoot: string;
  /** 禁止读写的位置（密钥、钥匙串、浏览器数据、Kaze 自身数据目录） */
  denyPaths?: string[];
  /** 额外允许写入的目录（例如日志或构建缓存） */
  extraWriteDirs?: string[];
};

let cachedBinary: { kind: SandboxKind; bin: string | null } | null = null;

function findInPath(name: string): string | null {
  for (const dir of shellPath().split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    if (existsSync(full)) return full;
  }
  return null;
}

function detectBinary(): { kind: SandboxKind; bin: string | null } {
  if (cachedBinary) return cachedBinary;
  if (process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec')) {
    cachedBinary = { kind: 'seatbelt', bin: '/usr/bin/sandbox-exec' };
  } else if (process.platform === 'linux') {
    const bwrap = findInPath('bwrap');
    cachedBinary = bwrap ? { kind: 'bwrap', bin: bwrap } : { kind: 'none', bin: null };
  } else {
    cachedBinary = { kind: 'none', bin: null };
  }
  return cachedBinary;
}

/** 查询当前系统的 OS 命令沙箱能力 */
export function sandboxInfo(): SandboxInfo {
  const { kind } = detectBinary();
  if (kind === 'seatbelt') {
    return {
      available: true,
      kind: 'seatbelt',
      label: 'macOS Seatbelt',
      detail: '命令写操作限制在工作文件夹与临时缓存内，并屏蔽密钥、钥匙串与浏览器敏感目录',
    };
  }
  if (kind === 'bwrap') {
    return {
      available: true,
      kind: 'bwrap',
      label: 'Linux Bubblewrap',
      detail: '系统目录只读挂载，仅当前工作文件夹与临时目录可写',
    };
  }
  return {
    available: false,
    kind: 'none',
    label: '当前系统不支持',
    detail: process.platform === 'win32'
      ? 'Windows 暂不支持 OS 级命令沙箱，仍按 Kaze 审批策略保护'
      : '未检测到 bubblewrap (bwrap)，仍按 Kaze 审批策略保护',
  };
}

function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function escapeScheme(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isInsideOrSame(child: string, parent: string): boolean {
  const a = process.platform === 'darwin' ? child.toLowerCase() : child;
  const b = process.platform === 'darwin' ? parent.toLowerCase() : parent;
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
}

/** 生成 macOS Seatbelt (.sb) 沙箱策略：默认放行读取，仅允许写入工作文件夹、临时目录与常见构建缓存，屏蔽敏感目录 */
export function buildSeatbeltProfile(opts: SandboxOptions): string {
  const ws = real(opts.workspaceRoot);
  const home = real(homedir());
  const tmp = real(tmpdir());

  const writeDirs = new Set<string>([
    ws,
    opts.workspaceRoot,
    '/tmp',
    '/private/tmp',
    '/private/var/folders',
    tmp,
    join(home, '.npm'),
    join(home, '.cache'),
    join(home, '.pnpm-store'),
    join(home, '.yarn'),
    join(home, '.cargo'),
    join(home, '.rustup'),
    join(home, '.gradle'),
    join(home, '.m2'),
    join(home, 'Library', 'Caches'),
    ...(opts.extraWriteDirs ?? []),
  ]);
  // 展开真实路径，避免符号链接导致 Seatbelt 不匹配
  const resolvedWrites = [...new Set([...writeDirs].flatMap((d) => [d, real(d)]))];

  // 过滤掉会覆盖工作文件夹本身的 deny（避免测试或特殊目录配置误杀）
  const denySubpaths = [...new Set((opts.denyPaths ?? []).flatMap((d) => [d, real(d)]))]
    .filter((d) => !isInsideOrSame(ws, d));

  const lines: string[] = [
    '(version 1)',
    '(allow default)',
    '(deny file-write*)',
    '(allow file-write*',
    '  (literal "/dev/null")',
    '  (literal "/dev/zero")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/dtracehelper")',
    '  (subpath "/dev/fd")',
    ...resolvedWrites.map((d) => `  (subpath "${escapeScheme(d)}")`),
    ')',
  ];
  if (denySubpaths.length) {
    lines.push(
      '(deny file-read* file-write*',
      ...denySubpaths.map((d) => `  (subpath "${escapeScheme(d)}")`),
      ')',
    );
  }
  return `${lines.join('\n')}\n`;
}

/** 把要运行的命令程序包进 OS 沙箱；不支持时原样返回且 sandboxed=false */
export function wrapSandboxedProgram(
  program: { file: string; args: string[] },
  opts: SandboxOptions,
): { program: { file: string; args: string[] }; cleanup: () => void; sandboxed: boolean } {
  const { kind, bin } = detectBinary();
  if (kind === 'seatbelt' && bin) {
    const profilePath = join(tmpdir(), `kaze-sb-${randomUUID()}.sb`);
    writeFileSync(profilePath, buildSeatbeltProfile(opts), { mode: 0o600 });
    return {
      program: { file: bin, args: ['-f', profilePath, program.file, ...program.args] },
      cleanup: () => {
        try { unlinkSync(profilePath); } catch { /* 已经删了 */ }
      },
      sandboxed: true,
    };
  }
  if (kind === 'bwrap' && bin) {
    const ws = real(opts.workspaceRoot);
    const args: string[] = [
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', '/tmp',
      '--bind', ws, ws,
      '--die-with-parent',
    ];
    for (const extra of opts.extraWriteDirs ?? []) {
      const r = real(extra);
      if (existsSync(r)) args.push('--bind', r, r);
    }
    args.push('--', program.file, ...program.args);
    return {
      program: { file: bin, args },
      cleanup: () => {},
      sandboxed: true,
    };
  }
  return { program, cleanup: () => {}, sandboxed: false };
}

// ---------- 沙箱内免小模型审批的常规开发/测试命令 ----------

const PM_SAFE_SUB = new Set(['test', 'run', 'exec', 'typecheck', 'build', 'lint', 'check', 'fmt', 'format']);
const DIRECT_DEV_TOOLS = new Set([
  'vitest', 'jest', 'mocha', 'ava', 'tap', 'tsc', 'tsx', 'eslint', 'prettier', 'biome', 'oxlint',
  'pytest', 'mypy', 'ruff', 'flake8', 'black', 'isort', 'pylint', 'unittest',
  'make', 'cmake', 'ctest', 'ninja',
]);
const NPX_SAFE_TOOLS = new Set(['vitest', 'jest', 'tsc', 'tsx', 'eslint', 'prettier', 'biome', 'vite', 'next', 'nuxt', 'astro', 'svelte-check', 'vue-tsc', 'playwright']);

/**
 * 在 OS 沙箱已激活的前提下，判断是不是常规本地开发/测试/构建/检查命令。
 * 命中时在「替我审批」模式下可直接放行，省去小模型审批往返，明显提速编码循环。
 * 任何含管道、重定向、多条拼接或 dangerousCommand 的命令一律不命中。
 */
export function isRoutineDevCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd || /[;&|<>`$\n\r(){}]/.test(cmd)) return false;
  if (dangerousCommand(cmd)) return false;
  const args = splitArgs(cmd);
  if (!args.length) return false;
  const prog = args[0].split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
  const sub = args[1]?.toLowerCase() ?? '';
  if (DIRECT_DEV_TOOLS.has(prog)) return true;
  if (prog === 'npm' || prog === 'pnpm' || prog === 'yarn' || prog === 'bun') {
    return PM_SAFE_SUB.has(sub);
  }
  if (prog === 'npx' || prog === 'pnpx' || prog === 'bunx') {
    const target = sub.replace(/^@[^/]+\//, '').replace(/@[\w.-]+$/, '');
    return NPX_SAFE_TOOLS.has(target);
  }
  if (prog === 'cargo') return ['test', 'check', 'build', 'clippy', 'fmt', 'bench', 'doc'].includes(sub);
  if (prog === 'go') return ['test', 'build', 'vet', 'fmt', 'doc'].includes(sub);
  if (prog === 'dotnet') return ['test', 'build', 'format'].includes(sub);
  if (prog === 'gradle' || prog === 'gradlew') return ['test', 'check', 'build', 'compilejava', 'compilekotlin'].includes(sub);
  if (prog === 'mvn' || prog === 'mvnw') return ['test', 'compile', 'verify', 'checkstyle:check'].includes(sub);
  if (prog === 'node') return sub === '--test' || sub === '--check' || sub === '-c';
  if (prog === 'python' || prog === 'python3') {
    return sub === '-m' && ['pytest', 'unittest', 'py_compile', 'mypy', 'ruff', 'flake8', 'black'].includes(args[2]?.toLowerCase() ?? '');
  }
  return false;
}

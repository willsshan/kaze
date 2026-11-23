// 改完文件后的快速语法诊断（<100ms 级别，不拖慢编辑，只在明显语法错误时给模型一句提醒）
import { execFile } from 'node:child_process';
import * as nodeModule from 'node:module';
import { extname } from 'node:path';

export type DiagnosticResult = {
  ok: boolean;
  error?: string;
  tool?: string;
};

function runCheck(cmd: string, args: string[], timeoutMs = 2_000): Promise<{ ok: boolean; err: string; missing?: boolean }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 }, (error, _stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, err: '' });
        return;
      }
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        resolve({ ok: true, err: '', missing: true });
        return;
      }
      const msg = (stderr || error.message || '').trim().split('\n').slice(0, 5).join('\n');
      resolve({ ok: false, err: msg });
    });
  });
}

/** 对刚写入的 .json / .ts / .js / .py 文件做零依赖快速语法检查；永不抛出异常 */
export async function quickDiagnose(absPath: string, content: string): Promise<DiagnosticResult> {
  const ext = extname(absPath).toLowerCase();
  try {
    if (ext === '.json') {
      try {
        JSON.parse(content);
        return { ok: true, tool: 'JSON.parse' };
      } catch (e) {
        return { ok: false, tool: 'JSON.parse', error: (e as Error).message };
      }
    }
    // Node 22.6+ 内建 stripTypeScriptTypes 能在 1-2ms 内校验纯 TS 语法（JSX 文件跳过，因内建解析器不含 JSX）
    if (ext === '.ts' || ext === '.mts' || ext === '.cts') {
      const strip = (nodeModule as unknown as { stripTypeScriptTypes?: (code: string) => string }).stripTypeScriptTypes;
      if (typeof strip === 'function') {
        try {
          strip(content);
          return { ok: true, tool: 'node:module' };
        } catch (e) {
          const msg = (e as Error).message ?? String(e);
          // 遇到 enum / namespace 等仅 transform 才支持的特性时不算语法错误
          if (/not supported in strip-only mode/i.test(msg)) return { ok: true, tool: 'node:module' };
          return { ok: false, tool: 'node:module', error: msg.split('\n').slice(0, 4).join('\n') };
        }
      }
      return { ok: true };
    }
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      const r = await runCheck(process.execPath, ['--check', absPath]);
      return r.ok ? { ok: true, tool: 'node --check' } : { ok: false, tool: 'node --check', error: r.err };
    }
    if (ext === '.py') {
      const r = await runCheck(process.platform === 'win32' ? 'python' : 'python3', ['-m', 'py_compile', absPath]);
      return r.ok ? { ok: true, tool: 'py_compile' } : { ok: false, tool: 'py_compile', error: r.err };
    }
  } catch {
    // 诊断工具本身异常时不影响编辑结果
  }
  return { ok: true };
}

// 工作区文件树浏览与直接预览（供桌面端右侧文件浏览/预览抽屉与点击引用芯片/路径链接使用）：
// 严格遵守 Workspace 路径安全边界与 sensitivePaths 敏感目录拦截，零新增外部依赖，
// 支持代码/文本（带行号区间高亮）、Markdown、图片（dataUrl）及 Word/PPT/PDF/Excel 文档内容预览。
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCUMENT_EXT, readDocument } from './documents.ts';
import { parsePathWithRange } from './tools.ts';
import { MAX_FILE_BYTES, Workspace, WorkspaceError, size } from './workspace.ts';

export type TreeEntry = {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
};

export type FilePreviewResult =
  | {
      kind: 'text';
      path: string;
      abs: string;
      size: number;
      ext: string;
      content: string;
      totalLines: number;
      truncated: boolean;
      highlightStart?: number;
      highlightEnd?: number;
    }
  | {
      kind: 'image';
      path: string;
      abs: string;
      size: number;
      ext: string;
      mimeType: string;
      dataUrl: string;
    }
  | {
      kind: 'document';
      path: string;
      abs: string;
      size: number;
      ext: string;
      content: string;
      totalLines: number;
      truncated: boolean;
    }
  | {
      kind: 'binary';
      path: string;
      abs: string;
      size: number;
      ext: string;
      reason: string;
    };

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_PREVIEW_CHARS = 260_000;
const MAX_PREVIEW_LINES = 4_000;

/** 列出工作文件夹指定子目录的一层直接子项（目录在前、文件在后，遵循 .gitignore 与敏感路径限制） */
export function listWorkspaceTree(
  workspaceRoot: string,
  dir = '',
  deny: string[] = [],
  limit = 500,
): { dir: string; entries: TreeEntry[] } {
  const ws = new Workspace(workspaceRoot, { deny });
  const cleanDir = (dir ?? '').trim().replace(/^\/+|\/+$/g, '');
  const entries: TreeEntry[] = [];
  for (const e of ws.walk(cleanDir, 1)) {
    entries.push({
      name: basename(e.abs),
      path: e.rel,
      isDir: e.isDir,
      size: e.size,
    });
    if (entries.length >= limit) break;
  }
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { dir: cleanDir, entries };
}

/** 清理 file:// 协议路径并提取行号区间 */
function normalizePreviewPath(raw: string): { cleanPath: string; highlightStart?: number; highlightEnd?: number } {
  let s = (raw ?? '').trim();
  let hashSuffix = '';
  if (s.startsWith('file://')) {
    const hashIdx = s.indexOf('#');
    if (hashIdx >= 0) {
      hashSuffix = s.slice(hashIdx);
      s = s.slice(0, hashIdx);
    }
    try {
      s = fileURLToPath(s);
    } catch {
      s = decodeURIComponent(s.replace(/^file:\/\//, ''));
    }
  }
  const parsed = parsePathWithRange(s + hashSuffix);
  const highlightStart = parsed.offset;
  const highlightEnd = parsed.offset && parsed.limit ? parsed.offset + parsed.limit - 1 : parsed.offset;
  return { cleanPath: parsed.path, highlightStart, highlightEnd };
}

/** 读取并生成工作区（或会话引用的本机路径）文件预览数据 */
export async function previewWorkspaceFile(
  workspaceRoot: string | null | undefined,
  rawPath: string,
  deny: string[] = [],
): Promise<FilePreviewResult> {
  const { cleanPath: initialPath, highlightStart, highlightEnd } = normalizePreviewPath(rawPath);
  if (!initialPath) throw new WorkspaceError('文件路径不能为空');

  const resolveCandidate = (candidate: string): { ws: Workspace; target: { abs: string; rel: string } } => {
    if (workspaceRoot && existsSync(workspaceRoot)) {
      const bound = new Workspace(workspaceRoot, { deny });
      try {
        return { ws: bound, target: bound.resolve(candidate) };
      } catch (e) {
        // 若传入绝对路径且不在工作文件夹内（如通过「+」引用的电脑文件），回退到受 deny 保护的整台电脑边界
        if (isAbsolute(candidate) || /^~(?=$|[\\/])/.test(candidate)) {
          const computer = new Workspace(homedir(), { computer: true, deny });
          return { ws: computer, target: computer.resolve(candidate) };
        }
        throw e;
      }
    }
    const computer = new Workspace(homedir(), { computer: true, deny });
    return { ws: computer, target: computer.resolve(candidate) };
  };

  let cleanPath = initialPath;
  let { ws, target } = resolveCandidate(cleanPath);

  // Markdown 渲染器会对中文路径和空格做 URL 百分号编码（如 docs/%E5%B7%A5%E5%8D%95.md），
  // 若按字面路径找不到且包含 %XX 编码，自动解码后再按同样的安全边界解析一次
  if (!existsSync(target.abs) && /%[0-9A-Fa-f]{2}/.test(cleanPath)) {
    try {
      const decoded = decodeURIComponent(cleanPath);
      if (decoded !== cleanPath) {
        const alt = resolveCandidate(decoded);
        if (existsSync(alt.target.abs)) {
          cleanPath = decoded;
          ws = alt.ws;
          target = alt.target;
        }
      }
    } catch {
      // 非法百分号序列：保留原路径报错
    }
  }

  if (!existsSync(target.abs)) throw new WorkspaceError(`文件不存在：${cleanPath}`);
  const st = statSync(target.abs);
  if (st.isDirectory()) throw new WorkspaceError(`${target.rel} 是文件夹`);

  const ext = extname(target.abs).toLowerCase();
  const mimeType = IMAGE_MIME[ext];
  if (mimeType) {
    if (st.size > MAX_IMAGE_BYTES) {
      return {
        kind: 'binary',
        path: target.rel,
        abs: target.abs,
        size: st.size,
        ext,
        reason: `图片文件过大（${size(st.size)}），超过 ${size(MAX_IMAGE_BYTES)} 预览上限`,
      };
    }
    const b64 = readFileSync(target.abs).toString('base64');
    return {
      kind: 'image',
      path: target.rel,
      abs: target.abs,
      size: st.size,
      ext,
      mimeType,
      dataUrl: `data:${mimeType};base64,${b64}`,
    };
  }

  if (DOCUMENT_EXT.test(target.abs)) {
    const full = await readDocument(target.abs);
    const lines = full.split('\n');
    const truncated = full.length > MAX_PREVIEW_CHARS || lines.length > MAX_PREVIEW_LINES;
    const content = truncated ? lines.slice(0, MAX_PREVIEW_LINES).join('\n').slice(0, MAX_PREVIEW_CHARS) : full;
    return {
      kind: 'document',
      path: target.rel,
      abs: target.abs,
      size: st.size,
      ext,
      content,
      totalLines: lines.length,
      truncated,
    };
  }

  if (st.size > MAX_FILE_BYTES) {
    return {
      kind: 'binary',
      path: target.rel,
      abs: target.abs,
      size: st.size,
      ext,
      reason: `文件过大（${size(st.size)}），超过 ${size(MAX_FILE_BYTES)} 预览上限`,
    };
  }

  try {
    const f = ws.read(cleanPath, target);
    if (!f) throw new WorkspaceError(`文件不存在：${cleanPath}`);
    const lines = f.text.split('\n');
    const truncated = f.text.length > MAX_PREVIEW_CHARS || lines.length > MAX_PREVIEW_LINES;
    const content = truncated ? lines.slice(0, MAX_PREVIEW_LINES).join('\n').slice(0, MAX_PREVIEW_CHARS) : f.text;
    return {
      kind: 'text',
      path: f.rel,
      abs: f.abs,
      size: st.size,
      ext,
      content,
      totalLines: lines.length,
      truncated,
      ...(highlightStart ? { highlightStart } : {}),
      ...(highlightEnd ? { highlightEnd } : {}),
    };
  } catch (e) {
    if (e instanceof WorkspaceError && e.message.includes('不是文本文件')) {
      return {
        kind: 'binary',
        path: target.rel,
        abs: target.abs,
        size: st.size,
        ext,
        reason: '二进制文件，暂不支持文本预览',
      };
    }
    throw e;
  }
}

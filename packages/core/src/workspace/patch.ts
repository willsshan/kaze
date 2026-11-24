// 跨文件原子补丁引擎（apply_patch）：
// 同时兼容结构化 operations[] 与 Codex 风格的 "*** Begin Patch ... *** End Patch" 补丁文本，
// 先在内存里校验全部文件的增、删、改、移，任何一处不匹配则整批零写入。
import { DOCUMENT_EXT } from './documents.ts';
import { WorkspaceError, toLf, type Workspace } from './workspace.ts';

export type PatchHunkEdit = {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
};

export type PatchOperation = {
  action: 'add' | 'update' | 'delete' | 'move';
  path: string;
  /** move 时的目标相对路径 */
  to_path?: string;
  /** add（或整篇覆盖）时的完整文件内容 */
  content?: string;
  /** update / move 时顺带应用的局部替换列表 */
  edits?: PatchHunkEdit[];
};

export type PlannedFileWrite = {
  action: 'add' | 'update' | 'delete';
  rel: string;
  abs: string;
  before: string | null;
  /** delete 时为 null */
  after: string | null;
};

const rtrim = (s: string) => s.replace(/[ \t]+$/, '');

/** 将 Codex 风格 "*** Begin Patch" 文本解析为统一的 PatchOperation[] */
export function parseCodexPatch(raw: string): PatchOperation[] {
  const lines = toLf(raw).split('\n');
  let start = 0;
  let end = lines.length;
  const beginIdx = lines.findIndex((l) => l.trim() === '*** Begin Patch');
  if (beginIdx >= 0) start = beginIdx + 1;
  const endIdx = lines.findIndex((l, idx) => idx >= start && l.trim() === '*** End Patch');
  if (endIdx >= 0) end = endIdx;

  const ops: PatchOperation[] = [];
  let i = start;
  while (i < end) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (line.startsWith('*** Add File: ')) {
      const path = line.slice('*** Add File: '.length).trim();
      i++;
      const body: string[] = [];
      while (i < end && !lines[i].startsWith('*** ')) {
        const l = lines[i++];
        body.push(l.startsWith('+') ? l.slice(1) : l);
      }
      ops.push({ action: 'add', path, content: body.join('\n') });
      continue;
    }
    if (line.startsWith('*** Delete File: ')) {
      const path = line.slice('*** Delete File: '.length).trim();
      i++;
      ops.push({ action: 'delete', path });
      continue;
    }
    if (line.startsWith('*** Update File: ')) {
      const path = line.slice('*** Update File: '.length).trim();
      i++;
      let toPath: string | undefined;
      if (i < end && lines[i].startsWith('*** Move to: ')) {
        toPath = lines[i].slice('*** Move to: '.length).trim();
        i++;
      }
      const edits: PatchHunkEdit[] = [];
      let oldChunk: string[] = [];
      let newChunk: string[] = [];
      const flushChunk = () => {
        if (oldChunk.length || newChunk.length) {
          edits.push({ old_text: oldChunk.join('\n'), new_text: newChunk.join('\n') });
          oldChunk = [];
          newChunk = [];
        }
      };
      while (i < end && !lines[i].startsWith('*** ')) {
        const l = lines[i++];
        if (l.startsWith('@@')) {
          flushChunk();
          continue;
        }
        if (l === '\\ No newline at end of file') continue;
        if (l.startsWith('+')) newChunk.push(l.slice(1));
        else if (l.startsWith('-')) oldChunk.push(l.slice(1));
        else if (l.startsWith(' ')) {
          oldChunk.push(l.slice(1));
          newChunk.push(l.slice(1));
        } else {
          oldChunk.push(l);
          newChunk.push(l);
        }
      }
      flushChunk();
      if (toPath) {
        ops.push({ action: 'move', path, to_path: toPath, ...(edits.length ? { edits } : {}) });
      } else {
        ops.push({ action: 'update', path, edits });
      }
      continue;
    }
    throw new WorkspaceError(`无法解析补丁第 ${i + 1} 行：${line}`);
  }
  if (!ops.length) throw new WorkspaceError('补丁里没有任何有效的文件操作');
  return ops;
}

/** 在内存文本上应用单处替换（精确匹配优先，行尾空白容错兜底） */
function applyOneEdit(src: string, edit: PatchHunkEdit, rel: string): string {
  const oldText = toLf(edit.old_text);
  const newText = toLf(edit.new_text);
  if (!oldText) throw new WorkspaceError(`${rel} 的补丁中 old_text 不能为空`);
  if (oldText === newText) return src;
  const exact = src.split(oldText).length - 1;
  if (exact === 1 || (exact > 1 && edit.replace_all)) {
    return edit.replace_all ? src.split(oldText).join(newText) : src.replace(oldText, () => newText);
  }
  if (exact > 1) {
    throw new WorkspaceError(`${rel} 中的补丁片段出现了 ${exact} 次，请补充上下文行使其唯一`);
  }
  const srcLines = src.split('\n');
  const oldLines = oldText.split('\n');
  const oldNorm = oldLines.map(rtrim);
  const hits: number[] = [];
  for (let i = 0; i <= srcLines.length - oldLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (rtrim(srcLines[i + j]) !== oldNorm[j]) { ok = false; break; }
    }
    if (ok) {
      hits.push(i);
      i += oldLines.length - 1;
    }
  }
  if (!hits.length) throw new WorkspaceError(`${rel} 中未找到匹配的补丁上下文，请先 read_file 核对最新内容`);
  if (hits.length > 1 && !edit.replace_all) throw new WorkspaceError(`${rel} 中补丁上下文出现了 ${hits.length} 次，请补充更多上下文`);
  const newLines = newText.split('\n');
  const out: string[] = [];
  let cur = 0;
  for (const pos of hits) {
    out.push(...srcLines.slice(cur, pos), ...newLines);
    cur = pos + oldLines.length;
  }
  out.push(...srcLines.slice(cur));
  return out.join('\n');
}

const withEol = (t: string, crlf: boolean) => (crlf ? t.replace(/\r?\n/g, '\r\n') : t);

/**
 * 在内存里预演并校验整批 PatchOperation，生成按文件落盘的原子计划。
 * 支持同一个补丁里对同一文件的连续操作或先改再移。
 */
export function planPatchOperations(
  ws: Workspace,
  ops: PatchOperation[],
  protect?: (abs: string) => string | null,
): PlannedFileWrite[] {
  type VirtualFile = {
    rel: string;
    abs: string;
    initialRaw: string | null;
    currentRaw: string | null;
    crlf: boolean;
  };
  const state = new Map<string, VirtualFile>();

  const loadFile = (rawPath: string): VirtualFile => {
    if (DOCUMENT_EXT.test(rawPath)) throw new WorkspaceError(`不支持在补丁中修改二进制文档：${rawPath}`);
    const { abs, rel } = ws.resolve(rawPath);
    const blocked = protect?.(abs);
    if (blocked) throw new WorkspaceError(blocked);
    const existing = state.get(abs);
    if (existing) return existing;
    const disk = ws.read(rawPath, { abs, rel });
    const vf: VirtualFile = {
      rel,
      abs,
      initialRaw: disk?.raw ?? null,
      currentRaw: disk?.raw ?? null,
      crlf: disk?.crlf ?? false,
    };
    state.set(abs, vf);
    return vf;
  };

  for (const op of ops) {
    if (op.action === 'add') {
      const f = loadFile(op.path);
      if (f.currentRaw !== null) throw new WorkspaceError(`要新建的文件已存在：${f.rel}（修改已有文件请用 update）`);
      f.currentRaw = toLf(op.content ?? '');
      f.crlf = false;
    } else if (op.action === 'delete') {
      const f = loadFile(op.path);
      if (f.currentRaw === null) throw new WorkspaceError(`要删除的文件不存在：${f.rel}`);
      f.currentRaw = null;
    } else if (op.action === 'update') {
      const f = loadFile(op.path);
      if (f.currentRaw === null) throw new WorkspaceError(`要修改的文件不存在：${f.rel}`);
      let text = toLf(f.currentRaw);
      if (op.content !== undefined && !op.edits?.length) {
        text = toLf(op.content);
      } else {
        if (!op.edits?.length) throw new WorkspaceError(`update ${f.rel} 需要提供 edits 或 content`);
        for (const e of op.edits) text = applyOneEdit(text, e, f.rel);
      }
      f.currentRaw = withEol(text, f.crlf);
    } else if (op.action === 'move') {
      if (!op.to_path?.trim()) throw new WorkspaceError(`move ${op.path} 需要提供 to_path`);
      const src = loadFile(op.path);
      if (src.currentRaw === null) throw new WorkspaceError(`要移动的源文件不存在：${src.rel}`);
      const dst = loadFile(op.to_path);
      if (dst.abs === src.abs) throw new WorkspaceError(`源路径与目标路径相同：${src.rel}`);
      if (dst.currentRaw !== null) throw new WorkspaceError(`目标文件已存在：${dst.rel}，请先确认或删除目标文件`);
      let text = toLf(src.currentRaw);
      for (const e of op.edits ?? []) text = applyOneEdit(text, e, src.rel);
      dst.currentRaw = withEol(text, src.crlf);
      dst.crlf = src.crlf;
      src.currentRaw = null;
    }
  }

  const planned: PlannedFileWrite[] = [];
  for (const f of state.values()) {
    if (f.initialRaw === f.currentRaw) continue;
    planned.push({
      action: f.currentRaw === null ? 'delete' : f.initialRaw === null ? 'add' : 'update',
      rel: f.rel,
      abs: f.abs,
      before: f.initialRaw,
      after: f.currentRaw,
    });
  }
  if (!planned.length) throw new WorkspaceError('补丁没有产生任何实际内容变化');
  return planned;
}

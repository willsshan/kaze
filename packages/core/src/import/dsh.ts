// 一键导入 DeepSeek Harness (dsh) 的历史会话：
// - 自动定位 $DSH_HOME/sessions 或 ~/.dsh/sessions（也支持用户手动选任意目录或单个 .jsonl / .jsonl.zstd 文件）
// - 零外部依赖：使用 Node 22 内置 node:zlib 的 zstdDecompressSync，支持 DSH 拼接 Zstandard 帧与明文 JSONL
// - 支持 v0~v4 格式版本（session.jsonl / session.vN.jsonl / session.vN.jsonl.zstd），同会话目录自动取最高代际
// - 按 dshId 去重，保留原会话时间戳、标题与（本机仍存在的）项目文件夹绑定，并自动建进 Kaze 的全文搜索索引
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Store } from '../store.ts';

const ZSTD_MAGIC = 0xfd2fb528;
const CANONICAL_LOG_RE = /^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$/i;
const IMPORTED_KV_KEY = 'dsh_imported_sessions';

export type DshSessionSummary = {
  dshId: string;
  title: string;
  cwd: string | null;
  cwdExists: boolean;
  createdAt: number;
  updatedAt: number;
  turns: number;
  messages: number;
  preview: string;
  version: number;
  isSubagent: boolean;
  filePath: string;
  /** 若已经导入过且该 Kaze 会话仍在，返回对应的 Kaze sessionId */
  importedSessionId: string | null;
};

export type DshScanResult = {
  root: string;
  exists: boolean;
  defaultRoot: string;
  total: number;
  newCount: number;
  subagentSkipped: number;
  sessions: DshSessionSummary[];
};

export type DshImportResult = {
  imported: { dshId: string; sessionId: string; title: string; messages: number; workspace: string | null }[];
  skipped: number;
  failed: { dshId: string; error: string }[];
};

type ParsedDshSession = {
  dshId: string;
  title: string;
  cwd: string | null;
  createdAt: number;
  updatedAt: number;
  version: number;
  isSubagent: boolean;
  preview: string;
  turns: number;
  messages: AgentMessage[];
  filePath: string;
};

/** 展开路径开头的 ~ */
function expandHome(p: string): string {
  const s = p.trim();
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2));
  return s;
}

/** 按 DSH 官方规则解析主目录：$DSH_HOME > ~/.dsh */
export function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env.DSH_HOME?.trim();
  return custom ? resolve(expandHome(custom)) : join(homedir(), '.dsh');
}

/** 默认的 DSH 会话根目录：<dshHome>/sessions */
export function defaultDshSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveDshHome(env), 'sessions');
}

/**
 * 扫描拼接 Zstandard 帧边界（与 DSH session-persistence-jsonl 的多帧容器完全兼容）。
 * 如果文件末尾因进程异常退出留有半截帧，会安全忽略该残帧并保留前面所有完整帧。
 */
export function scanZstdFrames(buf: Buffer): { start: number; end: number }[] {
  const frames: { start: number; end: number }[] = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 4) break;
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`不是有效的 Zstandard 帧（偏移 ${offset}）`);
    }
    offset += 4;
    if (offset >= buf.length) break;
    const descriptor = buf.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) throw new Error(`Zstandard 帧头保留位异常（偏移 ${offset - 1}）`);

    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictFlag = descriptor & 0x03;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const headerRest = (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes;
    if (buf.length - offset < headerRest) break;
    offset += headerRest;

    let complete = false;
    for (;;) {
      if (buf.length - offset < 3) break;
      const blockHeader = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) throw new Error(`Zstandard 块类型异常（偏移 ${offset - 3}）`);
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buf.length - offset < payloadBytes) break;
      offset += payloadBytes;
      if (lastBlock) {
        complete = true;
        break;
      }
    }
    if (!complete) break;
    if (checksum) {
      if (buf.length - offset < 4) break;
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return frames;
}

/** 读取一个 DSH 日志文件（自动识别 .zstd 拼接帧或明文 JSONL），返回完整文本 */
export function decodeDshLogBuffer(buf: Buffer): string {
  if (buf.length === 0) return '';
  if (buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC) {
    const frames = scanZstdFrames(buf);
    if (!frames.length) return '';
    const chunks: Buffer[] = [];
    for (const f of frames) {
      chunks.push(zstdDecompressSync(buf.subarray(f.start, f.end)));
    }
    return Buffer.concat(chunks).toString('utf-8');
  }
  return buf.toString('utf-8');
}

/** 从文本、图片或文件块数组里提取人类可读文字（兼容 DSH 的 UserMessage / AssistantMessage 内容格式） */
function extractVisibleText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string' && b.text) {
      parts.push(b.text);
    } else if (b.type === 'image') {
      const att = (b.attachment && typeof b.attachment === 'object' ? b.attachment : null) as Record<string, unknown> | null;
      const name = typeof att?.name === 'string' && att.name.trim() ? att.name.trim() : '图片';
      parts.push(`[图片: ${name}]`);
    } else if (b.type === 'file') {
      const att = (b.attachment && typeof b.attachment === 'object' ? b.attachment : null) as Record<string, unknown> | null;
      const name = typeof att?.name === 'string' && att.name.trim() ? att.name.trim() : '文件';
      parts.push(`[文件: ${name}]`);
    }
  }
  return parts.join('\n\n').trim();
}

/** 从助手消息内容块里提取思考过程（reasoning / thinking） */
function extractThinking(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const b = raw as Record<string, unknown>;
    if ((b.type === 'reasoning' || b.type === 'thinking') && typeof (b.text ?? b.thinking) === 'string') {
      const t = String(b.text ?? b.thinking).trim();
      if (t) parts.push(t);
    }
  }
  return parts.join('\n\n');
}

/** 把 DSH 的 token usage 映射到 Pi AssistantMessage 所需结构 */
function normalizeUsage(raw: unknown) {
  const u = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const num = (k: string) => (typeof u[k] === 'number' && Number.isFinite(u[k] as number) ? (u[k] as number) : 0);
  const input = num('inputTokens') || num('input') || num('promptTokens') || num('prompt_tokens');
  const output = num('outputTokens') || num('output') || num('completionTokens') || num('completion_tokens');
  const cacheRead = num('cacheReadTokens') || num('cacheRead') || num('cachedTokens');
  const cacheWrite = num('cacheWriteTokens') || num('cacheWrite');
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makeAssistantMessage(text: string, thinking: string, timestamp: number, usage: ReturnType<typeof normalizeUsage>): AgentMessage {
  const content: ({ type: 'thinking'; thinking: string } | { type: 'text'; text: string })[] = [];
  if (thinking) content.push({ type: 'thinking', thinking });
  if (text) content.push({ type: 'text', text });
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'deepseek',
    model: 'dsh-import',
    usage,
    stopReason: 'stop',
    timestamp,
  } as unknown as AgentMessage;
}

/**
 * 解析单个 DSH 会话日志文件（.jsonl 或 .jsonl.zstd）为 Kaze 可直接落库与续聊的消息列表。
 * 只保留用户与助手的可见对话内容及思考过程（过滤系统提示、内部注入上下文和异构工具调用结构，确保切到 Kaze 任意模型后都能顺畅续聊）。
 */
export function parseDshSessionFile(filePath: string): ParsedDshSession | null {
  const raw = readFileSync(filePath);
  const text = decodeDshLogBuffer(raw);
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return null;

  let headerObj: Record<string, unknown>;
  try {
    headerObj = JSON.parse(lines[0]) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!headerObj || typeof headerObj !== 'object' || headerObj.type !== 'session' || typeof headerObj.id !== 'string') {
    return null;
  }

  const dshId = headerObj.id;
  const version = typeof headerObj.version === 'number' ? headerObj.version : 0;
  const createdAt = typeof headerObj.createdAt === 'number' && headerObj.createdAt > 0 ? headerObj.createdAt : statSync(filePath).birthtimeMs || Date.now();
  const cwd = typeof headerObj.cwd === 'string' && headerObj.cwd.trim() ? headerObj.cwd.trim() : null;
  const isSubagent = headerObj.origin === 'subagent'
    || (typeof headerObj.delegationDepth === 'number' && headerObj.delegationDepth > 0)
    || typeof headerObj.parentSession === 'string';

  let title = '';
  let updatedAt = createdAt;
  let firstUserText = '';
  let turns = 0;

  // 合并同一轮里连续出现的助手步骤（例如先调工具再作答），让导入后的对话既干净又符合交替轮次
  type AccItem =
    | { role: 'user'; text: string; time: number }
    | { role: 'assistant'; texts: string[]; thinkings: string[]; time: number; usage: ReturnType<typeof normalizeUsage> };
  const items: AccItem[] = [];

  for (let i = 1; i < lines.length; i++) {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(lines[i]) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    const type = typeof ev.type === 'string' ? ev.type : '';
    const time = typeof ev.time === 'number' && ev.time > 0 ? ev.time : updatedAt;
    if (time > updatedAt) updatedAt = time;
    const data = (ev.data && typeof ev.data === 'object' ? ev.data : null) as Record<string, unknown> | null;
    if (!data) continue;

    if (type === 'session/title' && typeof data.title === 'string' && data.title.trim()) {
      title = data.title.replace(/\s+/g, ' ').trim();
      continue;
    }

    // compaction replace 事件保留原始日志顺序，只采纳 append（或老版本无 surfaceOp）
    const surfaceOp = ev.surfaceOp;
    if (surfaceOp !== undefined && surfaceOp !== 'append') continue;

    if (type === 'user/message') {
      const source = (data.source && typeof data.source === 'object' ? data.source : null) as Record<string, unknown> | null;
      // DSH 里 agent.inject() 产生的系统上下文 source.kind 不是 'user'，跳过
      if (source && typeof source.kind === 'string' && source.kind !== 'user') continue;
      const body = extractVisibleText(data.content ?? (data.message as Record<string, unknown> | undefined)?.content);
      if (!body) continue;
      if (!firstUserText) firstUserText = body;
      turns++;
      const prev = items.at(-1);
      if (prev?.role === 'user') {
        prev.text = `${prev.text}\n\n${body}`;
        prev.time = time;
      } else {
        items.push({ role: 'user', text: body, time });
      }
      continue;
    }

    if (type === 'assistant/message') {
      const msg = (data.message && typeof data.message === 'object' ? data.message : data) as Record<string, unknown>;
      const body = extractVisibleText(msg.content);
      const thinking = extractThinking(msg.content);
      if (!body && !thinking) continue;
      const usage = normalizeUsage(data.usage ?? msg.usage);
      const prev = items.at(-1);
      if (prev?.role === 'assistant') {
        if (body) prev.texts.push(body);
        if (thinking) prev.thinkings.push(thinking);
        prev.time = time;
        prev.usage.input += usage.input;
        prev.usage.output += usage.output;
        prev.usage.cacheRead += usage.cacheRead;
        prev.usage.cacheWrite += usage.cacheWrite;
        prev.usage.totalTokens += usage.totalTokens;
      } else {
        items.push({ role: 'assistant', texts: body ? [body] : [], thinkings: thinking ? [thinking] : [], time, usage });
      }
    }
  }

  const messages: AgentMessage[] = items.map((it) =>
    it.role === 'user'
      ? ({ role: 'user', content: it.text, timestamp: it.time } as unknown as AgentMessage)
      : makeAssistantMessage(it.texts.join('\n\n'), it.thinkings.join('\n\n'), it.time, it.usage),
  );

  const fallbackTitle = firstUserText.replace(/\s+/g, ' ').trim().slice(0, 24) || 'DSH 导入会话';
  return {
    dshId,
    title: (title || fallbackTitle).slice(0, 48),
    cwd,
    createdAt,
    updatedAt,
    version,
    isSubagent,
    preview: firstUserText.replace(/\s+/g, ' ').trim().slice(0, 120),
    turns,
    messages,
    filePath,
  };
}

/** 找出给定目录（或单个文件）里所有的 DSH 会话文件，同目录只取最高代际（如 v4 > v3 > v0） */
function discoverLogFiles(rootPath: string): string[] {
  if (!existsSync(rootPath)) return [];
  const st = statSync(rootPath);
  if (st.isFile()) return [rootPath];

  // 如果用户选的是 ~/.dsh 根目录而不是 ~/.dsh/sessions，自动钻进 sessions 子目录
  const sessionsChild = join(rootPath, 'sessions');
  const startDir = basename(rootPath) !== 'sessions' && existsSync(sessionsChild) && statSync(sessionsChild).isDirectory()
    ? sessionsChild
    : rootPath;

  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // 先检查当前目录里有没有规范的 session[.vN].jsonl[.zstd]
    let bestCanonical: { path: string; ver: number; zstd: boolean; mtime: number } | null = null;
    const otherJsonl: string[] = [];
    const subdirs: string[] = [];

    for (const ent of entries) {
      if (ent.name === 'node_modules' || ent.name === '.git') continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        subdirs.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      const m = CANONICAL_LOG_RE.exec(ent.name);
      if (m) {
        const ver = m[1] ? Number(m[1]) : 0;
        const zstd = !!m[2];
        const mtime = statSync(full).mtimeMs;
        if (
          !bestCanonical
          || ver > bestCanonical.ver
          || (ver === bestCanonical.ver && zstd && !bestCanonical.zstd)
          || (ver === bestCanonical.ver && zstd === bestCanonical.zstd && mtime > bestCanonical.mtime)
        ) {
          bestCanonical = { path: full, ver, zstd, mtime };
        }
      } else if (/\.jsonl(\.zstd)?$/i.test(ent.name)) {
        otherJsonl.push(full);
      }
    }

    if (bestCanonical) {
      found.push(bestCanonical.path);
    } else {
      found.push(...otherJsonl);
    }
    for (const sub of subdirs) walk(sub, depth + 1);
  };

  walk(startDir, 0);
  return found;
}

/** 读写已导入的 DSH 会话映射（dshId -> Kaze sessionId），自动清理已被删除的会话 */
function loadImportedMap(store: Store): Record<string, string> {
  const raw = store.kvGet(IMPORTED_KV_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, string>;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && store.getSession(v)) clean[k] = v;
    }
    return clean;
  } catch {
    return {};
  }
}

function saveImportedMap(store: Store, map: Record<string, string>) {
  store.kvSet(IMPORTED_KV_KEY, JSON.stringify(map));
}

/** 扫描指定路径（默认 ~/.dsh/sessions）中可导入的 DSH 会话列表 */
export function scanDshSessions(store: Store, opts: { root?: string; includeSubagents?: boolean } = {}): DshScanResult {
  const defaultRoot = defaultDshSessionsRoot();
  const root = opts.root?.trim() ? resolve(expandHome(opts.root)) : defaultRoot;
  if (!existsSync(root)) {
    return { root, exists: false, defaultRoot, total: 0, newCount: 0, subagentSkipped: 0, sessions: [] };
  }

  const importedMap = loadImportedMap(store);
  const files = discoverLogFiles(root);
  const byId = new Map<string, ParsedDshSession>();
  let subagentSkipped = 0;

  for (const f of files) {
    let parsed: ParsedDshSession | null = null;
    try {
      parsed = parseDshSessionFile(f);
    } catch {
      continue;
    }
    if (!parsed || parsed.messages.length === 0) continue;
    if (parsed.isSubagent && !opts.includeSubagents) {
      subagentSkipped++;
      continue;
    }
    const existing = byId.get(parsed.dshId);
    if (!existing || parsed.version > existing.version || (parsed.version === existing.version && parsed.updatedAt > existing.updatedAt)) {
      byId.set(parsed.dshId, parsed);
    }
  }

  const sessions: DshSessionSummary[] = [...byId.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((s) => ({
      dshId: s.dshId,
      title: s.title,
      cwd: s.cwd,
      cwdExists: !!(s.cwd && existsSync(s.cwd)),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turns: s.turns,
      messages: s.messages.length,
      preview: s.preview,
      version: s.version,
      isSubagent: s.isSubagent,
      filePath: s.filePath,
      importedSessionId: importedMap[s.dshId] ?? null,
    }));

  return {
    root,
    exists: true,
    defaultRoot,
    total: sessions.length,
    newCount: sessions.filter((s) => !s.importedSessionId).length,
    subagentSkipped,
    sessions,
  };
}

/** 一键导入全部（或选定的）DSH 会话到指定 Agent 下 */
export function importDshSessions(
  store: Store,
  opts: {
    root?: string;
    ids?: string[];
    agentId?: string;
    bindWorkspace?: boolean;
    includeSubagents?: boolean;
  } = {},
): DshImportResult {
  const defaultRoot = defaultDshSessionsRoot();
  const root = opts.root?.trim() ? resolve(expandHome(opts.root)) : defaultRoot;
  if (!existsSync(root)) throw new Error(`找不到 DSH 会话目录：${root}`);

  const importedMap = loadImportedMap(store);
  const files = discoverLogFiles(root);
  const wantIds = opts.ids?.length ? new Set(opts.ids) : null;
  const bindWorkspace = opts.bindWorkspace !== false;
  const agentId = opts.agentId || 'kaze';

  const byId = new Map<string, ParsedDshSession>();
  for (const f of files) {
    let parsed: ParsedDshSession | null = null;
    try {
      parsed = parseDshSessionFile(f);
    } catch {
      continue;
    }
    if (!parsed || parsed.messages.length === 0) continue;
    if (parsed.isSubagent && !opts.includeSubagents && !(wantIds && wantIds.has(parsed.dshId))) continue;
    const existing = byId.get(parsed.dshId);
    if (!existing || parsed.version > existing.version || (parsed.version === existing.version && parsed.updatedAt > existing.updatedAt)) {
      byId.set(parsed.dshId, parsed);
    }
  }

  const imported: DshImportResult['imported'] = [];
  const failed: DshImportResult['failed'] = [];
  let skipped = 0;

  const targets = [...byId.values()]
    .filter((s) => !wantIds || wantIds.has(s.dshId))
    .sort((a, b) => a.updatedAt - b.updatedAt);

  for (const s of targets) {
    if (importedMap[s.dshId]) {
      skipped++;
      continue;
    }
    try {
      const workspace = bindWorkspace && s.cwd && existsSync(s.cwd) ? s.cwd : null;
      const created = store.importSession({
        agentId,
        title: s.title,
        workspace,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messages: s.messages,
      });
      importedMap[s.dshId] = created.id;
      imported.push({ dshId: s.dshId, sessionId: created.id, title: created.title, messages: s.messages.length, workspace });
    } catch (e) {
      failed.push({ dshId: s.dshId, error: e instanceof Error ? e.message : String(e) });
    }
  }

  if (imported.length > 0) saveImportedMap(store, importedMap);
  return { imported, skipped, failed };
}

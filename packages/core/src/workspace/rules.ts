// 层级化项目规范发现：
// 1. 根目录加载 AGENTS.md / CLAUDE.md 及 .claude/rules/*.md、.cursor/rules/*.mdc；
// 2. 访问子目录文件时按需发现沿途的 AGENTS.md / CLAUDE.md（同一会话每目录只注入一次，不破坏系统提示词前缀缓存）。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { toLf, type Workspace } from './workspace.ts';

function stripFrontmatter(md: string): { meta: string; body: string } {
  const clean = toLf(md);
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(clean);
  if (!m) return { meta: '', body: clean.trim() };
  const descMatch = /^(?:description|globs):\s*(.+)$/m.exec(m[1]);
  return { meta: descMatch ? descMatch[1].trim() : '', body: clean.slice(m[0].length).trim() };
}

function loadRuleDir(dirAbs: string, relPrefix: string, exts: RegExp): string[] {
  if (!existsSync(dirAbs) || !statSync(dirAbs).isDirectory()) return [];
  let names: string[] = [];
  try {
    names = readdirSync(dirAbs).filter((n) => exts.test(n)).sort();
  } catch {
    return [];
  }
  const blocks: string[] = [];
  for (const name of names.slice(0, 12)) {
    const full = join(dirAbs, name);
    try {
      if (!statSync(full).isFile() || statSync(full).size > 64 * 1024) continue;
      const { meta, body } = stripFrontmatter(readFileSync(full, 'utf-8'));
      if (!body) continue;
      const title = `${relPrefix}/${name}${meta ? `（${meta}）` : ''}`;
      blocks.push(`#### ${title}\n${body.slice(0, 2_000)}`);
    } catch { /* ignore */ }
  }
  return blocks;
}

/** 读取根目录项目规范（AGENTS.md / CLAUDE.md + .claude/rules + .cursor/rules） */
export function loadRootProjectRules(ws: Workspace, limit = 10_000): { file: string; text: string } | null {
  const sections: string[] = [];
  let primaryFile = '';

  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    const abs = join(ws.root, file);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const text = toLf(readFileSync(abs, 'utf-8')).trim();
    if (!text) continue;
    primaryFile = file;
    sections.push(text.length > limit ? `${text.slice(0, limit)}\n…（后面还有，需要时用 read_file 读 ${file}）` : text);
    break;
  }

  const claudeRules = loadRuleDir(join(ws.root, '.claude', 'rules'), '.claude/rules', /\.md$/i);
  const cursorRules = loadRuleDir(join(ws.root, '.cursor', 'rules'), '.cursor/rules', /\.(md|mdc)$/i);
  const extra = [...claudeRules, ...cursorRules];
  if (extra.length) {
    if (!primaryFile) primaryFile = claudeRules.length ? '.claude/rules' : '.cursor/rules';
    sections.push(extra.join('\n\n'));
  }

  if (!sections.length) return null;
  const combined = sections.join('\n\n');
  return {
    file: primaryFile,
    text: combined.length > limit + 4_000 ? `${combined.slice(0, limit + 4_000)}\n…（规则已截断）` : combined,
  };
}

/**
 * 访问子目录文件或目录时，查找从工作区根（不含根）到目标所在目录沿途尚未加载过的 AGENTS.md / CLAUDE.md。
 * 命中的目录会记入 seenDirs，同一会话只提示一次。
 */
export function discoverSubdirRules(ws: Workspace, relPath: string, seenDirs: Set<string>, isDirectory = false): string {
  if (ws.computer) return '';
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!norm || norm === '.') return '';
  const dirRel = isDirectory ? norm : dirname(norm);
  if (!dirRel || dirRel === '.') return '';

  const segs = dirRel.split('/').filter(Boolean);
  const found: string[] = [];
  let curRel = '';
  for (const seg of segs) {
    curRel = curRel ? `${curRel}/${seg}` : seg;
    if (seenDirs.has(curRel)) continue;
    seenDirs.add(curRel);
    const dirAbs = join(ws.root, ...curRel.split('/'));
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const candidate = join(dirAbs, name);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile() && statSync(candidate).size <= 64 * 1024) {
          const text = toLf(readFileSync(candidate, 'utf-8')).trim();
          if (text) {
            found.push(`【子目录项目规范：${curRel}/${name}】\n${text.slice(0, 3_000)}`);
            break;
          }
        }
      } catch { /* ignore */ }
    }
  }
  return found.length ? `\n\n${found.join('\n\n')}` : '';
}

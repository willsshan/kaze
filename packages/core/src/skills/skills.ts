// 技能：每个技能是一个文件夹，入口是 SKILL.md。连接了笔记文件夹时放在 Kaze/Skills/ 下（记忆即笔记，
// 用户在 Obsidian 里也能改，Kaze 的改动进改动记录、能撤销）；还没连接时先放在 <数据目录>/skills/，连上后自动搬过去。
// SKILL.md
// 开头用 YAML frontmatter 写 name 和 description，和 Claude / Hana 的技能格式通用，可以直接拷进来用。
// 平时提示词里只放每个技能一行说明，模型判断用得上时再用 use_skill 读全文，省 token。
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { ConfigStore } from '../config.ts';
import { estimateTokens, screen } from '../memory/memory.ts';
import type { Journal } from '../vault/journal.ts';
import type { Notes } from '../vault/notes.ts';
import { KAZE_AREA, toLf } from '../vault/vault.ts';
import { SKILL_PRESETS, findPreset, type SkillPreset } from './presets.ts';

export const SKILLS_DIR = `${KAZE_AREA}/Skills`;
type WriteMeta = { reason: string; actor: 'kaze' | 'user'; sessionId?: string | null };

export type SkillPresetView = SkillPreset & {
  installed: boolean;
  installedId: string | null;
};

export type Skill = {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  dir: string;
  /** SKILL.md 正文（不含 frontmatter）的 token 估算，只有用到时才花 */
  bodyTokens: number;
  /** 文件夹里除 SKILL.md 之外的文件 */
  files: string[];
  error?: string;
};

const ENTRY = 'SKILL.md';
const MAX_FILES = 50;

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) as string; } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

export function parseSkill(text: string): { name: string; description: string; body: string } {
  const clean = text.replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean);
  const meta: Record<string, string> = {};
  if (m) {
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      // 只解析顶层字段，避免 metadata 等缩进子字段覆盖顶层 name / description
      const kv = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      const raw = kv[2].trim();
      // 支持 YAML 多行块标量（>、>-、|、|- 等），兼容 ECC / Claude Code 的多行 description
      const block = /^([>|])([+-])?\s*(?:#.*)?$/.exec(raw);
      if (block) {
        const folded = block[1] === '>';
        const collected: string[] = [];
        while (i + 1 < lines.length && (/^\s*$/.test(lines[i + 1]) || /^[ \t]+\S/.test(lines[i + 1]))) {
          i++;
          collected.push(lines[i]);
        }
        const indents = collected.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)![0].length);
        const min = indents.length ? Math.min(...indents) : 0;
        const dedented = collected.map((l) => (l.trim() ? l.slice(min) : ''));
        while (dedented.length && !dedented[dedented.length - 1]) dedented.pop();
        if (folded) {
          const paras: string[] = [];
          let cur: string[] = [];
          for (const l of dedented) {
            if (!l) {
              if (cur.length) { paras.push(cur.join(' ')); cur = []; }
            } else cur.push(l.trim());
          }
          if (cur.length) paras.push(cur.join(' '));
          meta[key] = paras.join('\n').trim();
        } else {
          meta[key] = dedented.join('\n').trim();
        }
      } else {
        meta[key] = unquoteYaml(raw);
      }
    }
  }
  return { name: meta.name ?? '', description: meta.description ?? '', body: m ? clean.slice(m[0].length) : clean };
}

export function renderSkill(name: string, description: string, body: string): string {
  const q = (s: string) => (/[:#'"\n]/.test(s) ? JSON.stringify(s) : s);
  return `---\nname: ${q(name.trim())}\ndescription: ${q(description.replace(/\s+/g, ' ').trim())}\n---\n\n${body.trim()}\n`;
}

const slug = (name: string) =>
  name.trim().replace(/[\\/:*?"<>|.\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'skill';

export class Skills {
  private readonly fallback: string;

  constructor(dataDir: string, private readonly config: ConfigStore, private readonly notes?: Notes, private readonly journal?: Journal) {
    this.fallback = join(dataDir, 'skills');
  }

  /** 当前存放技能的目录 */
  get root(): string {
    const v = this.notes?.vault;
    const dir = v ? join(v.root, SKILLS_DIR) : this.fallback;
    mkdirSync(dir, { recursive: true });
    if (v) this.migrate(dir);
    return dir;
  }

  /** 连接笔记文件夹之前建的技能，搬进 Kaze/Skills/ */
  private migrate(dest: string) {
    if (!existsSync(this.fallback)) return;
    for (const id of readdirSync(this.fallback)) {
      const src = join(this.fallback, id);
      if (id.startsWith('.') || !statSync(src).isDirectory()) continue;
      if (!existsSync(join(dest, id))) copyDir(src, join(dest, id));
      rmSync(src, { recursive: true, force: true });
    }
  }

  /** 写 SKILL.md：在笔记文件夹里就经过写入日志（改动记录里能看、能撤销），否则直接写 */
  private writeEntry(id: string, content: string | null, summary: string, meta: WriteMeta) {
    const v = this.notes?.vault;
    if (v && this.journal) {
      const path = `${SKILLS_DIR}/${id}/${ENTRY}`;
      const before = v.read(path)?.text ?? null;
      if (before === content) return;
      this.journal.write(v, { path, after: content, summary, reason: meta.reason, actor: meta.actor, sessionId: meta.sessionId ?? null, tool: 'skill' });
      this.notes!.reindexSoon(200);
      return;
    }
    if (content === null) rmSync(join(this.root, id, ENTRY), { force: true });
    else writeFileSync(join(this.root, id, ENTRY), content);
  }

  private disabled(): Set<string> {
    return new Set(this.config.get().skills?.disabled ?? []);
  }

  list(): Skill[] {
    const off = this.disabled();
    const out: Skill[] = [];
    const root = this.root;
    for (const id of readdirSync(root).sort()) {
      const dir = join(root, id);
      if (id.startsWith('.') || !statSync(dir).isDirectory()) continue;
      const entry = join(dir, ENTRY);
      const files = listFiles(dir).filter((f) => f !== ENTRY);
      if (!existsSync(entry)) {
        out.push({ id, name: id, description: '', enabled: false, dir, bodyTokens: 0, files, error: `缺少 ${ENTRY}` });
        continue;
      }
      const { name, description, body } = parseSkill(toLf(readFileSync(entry, 'utf-8')));
      out.push({
        id, name: name || id, description, enabled: !off.has(id), dir, bodyTokens: estimateTokens(body), files,
        ...(description ? {} : { error: '没有写 description，Kaze 不知道什么时候该用它' }),
      });
    }
    return out;
  }

  /** 提示词里用的：启用且写了说明的技能 */
  active(): Skill[] {
    return this.list().filter((s) => s.enabled && !s.error);
  }

  private dirOf(id: string): string {
    const root = this.root;
    const dir = resolve(root, id);
    if (!dir.startsWith(root + sep) || !existsSync(join(dir, ENTRY))) throw new Error(`没有叫「${id}」的技能`);
    return dir;
  }

  read(id: string): string {
    return toLf(readFileSync(join(this.dirOf(id), ENTRY), 'utf-8'));
  }

  /** 读技能文件夹里的附带文件（模板、示例等），不允许跳出这个文件夹 */
  readFile(id: string, file: string): string {
    const dir = this.dirOf(id);
    const abs = resolve(dir, file);
    if (!abs.startsWith(dir + sep) || !existsSync(abs) || !statSync(abs).isFile()) throw new Error(`技能「${id}」里没有 ${file}`);
    return readFileSync(abs, 'utf-8');
  }

  /** 按名字或目录名找技能（模型调用时两种都可能传）；all 为 true 时也找停用的 */
  find(nameOrId: string, all = false): Skill | undefined {
    const list = all ? this.list() : this.active();
    return list.find((s) => s.id === nameOrId) ?? list.find((s) => s.name === nameOrId);
  }

  create(name: string, description: string, body: string, meta: WriteMeta = { reason: '在「技能与工具」里新建', actor: 'user' }): Skill {
    if (!name.trim()) throw new Error('技能需要一个名字');
    if (meta.actor === 'kaze') guard(`${name}\n${description}\n${body}`);
    const root = this.root;
    let id = slug(name);
    for (let i = 2; existsSync(join(root, id)); i++) id = `${slug(name)}-${i}`;
    mkdirSync(join(root, id));
    this.writeEntry(id, renderSkill(name, description, body), `新建技能「${name.trim()}」`, meta);
    return this.list().find((s) => s.id === id)!;
  }

  save(id: string, content: string, meta: WriteMeta = { reason: '在「技能与工具」里修改', actor: 'user' }, summary?: string) {
    this.dirOf(id);
    if (meta.actor === 'kaze') guard(content);
    this.writeEntry(id, content, summary ?? `修改技能「${parseSkill(content).name || id}」`, meta);
  }

  setEnabled(id: string, enabled: boolean) {
    const off = this.disabled();
    if (enabled) off.delete(id);
    else off.add(id);
    this.config.update({ skills: { disabled: [...off] } });
  }

  remove(id: string) {
    const root = this.root;
    const dir = resolve(root, id);
    if (!dir.startsWith(root + sep) || !existsSync(dir)) throw new Error('没有这个技能');
    // SKILL.md 先经过写入日志删除，误删了还能从改动记录里撤销回来
    if (existsSync(join(dir, ENTRY))) this.writeEntry(id, null, `删除技能「${id}」`, { reason: '在「技能与工具」里删除', actor: 'user' });
    rmSync(dir, { recursive: true, force: true });
    this.setEnabled(id, true);
  }

  /** 角色卡导出用：技能文件夹里的文本文件（路径 → 内容）；图片等二进制文件跳过，放进 skipped */
  exportFiles(id: string): { files: Record<string, string>; skipped: string[] } {
    const dir = this.dirOf(id);
    const files: Record<string, string> = {};
    const skipped: string[] = [];
    for (const f of [ENTRY, ...listFiles(dir).filter((x) => x !== ENTRY)]) {
      const buf = readFileSync(join(dir, f));
      if (buf.includes(0) || buf.length > 200_000) skipped.push(f);
      else files[f] = toLf(buf.toString('utf-8'));
    }
    return { files, skipped };
  }

  /** 角色卡导入用：新建一个技能文件夹并写入文件。SKILL.md 经过写入日志，能在改动记录里撤销 */
  add(name: string, files: Record<string, string>, meta: WriteMeta): Skill {
    if (typeof files[ENTRY] !== 'string') throw new Error(`技能「${name}」缺少 ${ENTRY}`);
    const root = this.root;
    let id = slug(name);
    for (let i = 2; existsSync(join(root, id)); i++) id = `${slug(name)}-${i}`;
    const dir = join(root, id);
    mkdirSync(dir);
    for (const [f, text] of Object.entries(files)) {
      if (f === ENTRY) continue;
      const abs = resolve(dir, f);
      if (!abs.startsWith(dir + sep) || f.split('/').some((p) => p.startsWith('.'))) continue;
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, text);
    }
    this.writeEntry(id, files[ENTRY], `导入技能「${name}」`, meta);
    return this.list().find((s) => s.id === id)!;
  }

  /** 内置精选技能库（改编自 affaan-m/ECC），附带是否已安装状态 */
  presets(): SkillPresetView[] {
    const cur = this.list();
    return SKILL_PRESETS.map((p) => {
      const hit = cur.find((s) => s.id === p.id || s.name.toLowerCase() === p.name.toLowerCase() || s.id === slug(p.name));
      return { ...p, installed: !!hit, installedId: hit?.id ?? null };
    });
  }

  /** 一键安装精选技能：写成普通 SKILL.md，进改动记录、可撤销；已安装的自动跳过 */
  installPresets(ids: string[]): Skill[] {
    if (!ids.length) return [];
    const cur = this.list();
    const added: string[] = [];
    const root = this.root;
    for (const presetId of ids) {
      const p = findPreset(presetId);
      if (!p) throw new Error(`没有叫「${presetId}」的精选技能`);
      if (cur.some((s) => s.id === p.id || s.name.toLowerCase() === p.name.toLowerCase() || s.id === slug(p.name))) continue;
      let id = slug(p.id);
      for (let i = 2; existsSync(join(root, id)); i++) id = `${slug(p.id)}-${i}`;
      mkdirSync(join(root, id), { recursive: true });
      this.writeEntry(id, renderSkill(p.name, p.description, p.body), `安装精选技能「${p.name}」`, {
        reason: `从精选技能库安装（${p.source} · ${p.upstream}）`,
        actor: 'user',
      });
      added.push(id);
      const created = this.list().find((s) => s.id === id);
      if (created) cur.push(created);
    }
    return this.list().filter((s) => added.includes(s.id));
  }

  /** 从一个文件夹导入：支持单个技能、多个技能子目录，以及 ECC / 插件仓库根目录（其下有 skills/ 子目录） */
  import(src: string): Skill[] {
    const abs = resolve(src);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error('请选择一个文件夹');
    const findChildren = (dir: string) =>
      readdirSync(dir)
        .filter((d) => !d.startsWith('.'))
        .map((d) => join(dir, d))
        .filter((d) => statSync(d).isDirectory() && existsSync(join(d, ENTRY)));
    let sources: string[];
    if (existsSync(join(abs, ENTRY))) {
      sources = [abs];
    } else {
      sources = findChildren(abs);
      if (!sources.length) {
        const sub = join(abs, 'skills');
        if (existsSync(sub) && statSync(sub).isDirectory()) sources = findChildren(sub);
      }
    }
    if (!sources.length) throw new Error(`这个文件夹里没有找到 ${ENTRY}。技能文件夹里需要有一个 ${ENTRY} 文件（或包含 skills/ 子目录）。`);
    const added: string[] = [];
    const root = this.root;
    for (const s of sources) {
      let id = slug(basename(s));
      for (let i = 2; existsSync(join(root, id)); i++) id = `${slug(basename(s))}-${i}`;
      copyDir(s, join(root, id), ENTRY);
      const raw = toLf(readFileSync(join(s, ENTRY), 'utf-8'));
      const label = parseSkill(raw).name || id;
      this.writeEntry(id, raw, `导入技能「${label}」`, { reason: '从文件夹导入技能', actor: 'user' });
      added.push(id);
    }
    return this.list().filter((s) => added.includes(s.id));
  }
}

/** Kaze 自己写的技能会常驻提示词，和记忆一样先查有没有密钥或改写指令的内容 */
function guard(text: string) {
  const bad = screen(text);
  if (bad) throw new Error(bad.replace('记忆', '技能'));
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name.startsWith('.') || out.length >= MAX_FILES) continue;
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * 复制整个文件夹，跳过隐藏文件。不用 fs.cpSync：Node 22 在 Windows 上遇到中文等非英文路径会直接让进程崩溃。
 */
export function copyDir(src: string, dest: string, skipRootFile?: string) {
  mkdirSync(dest, { recursive: true });
  for (const name of readdirSync(src)) {
    if (name.startsWith('.') || (skipRootFile && name === skipRootFile)) continue;
    const from = join(src, name);
    const to = join(dest, name);
    if (statSync(from).isDirectory()) copyDir(from, to);
    else copyFileSync(from, to);
  }
}

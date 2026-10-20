// 角色卡：把一个 Agent 导出成一个文件（人格、名字、头像，可选附带技能和它的记忆），在另一台电脑上导入。
// 文件就是一段 JSON，扩展名 .kaze。「关于我」是用户自己的信息，从不放进角色卡；近况（日记）也不放。
import type { MemoryService } from '../memory/memory.ts';
import { screen } from '../memory/memory.ts';
import { parseSkill, type Skills } from '../skills/skills.ts';
import { checkAgentName, type AgentInfo, type Agents } from './agents.ts';

export const CARD_KIND = 'kaze-agent-card';
export const CARD_EXT = 'kaze';

export type CardSkill = { name: string; description: string; files: Record<string, string> };
export type AgentCard = {
  kind: typeof CARD_KIND;
  version: 1;
  exportedAt: string;
  agent: { name: string; avatar: string; color: string };
  persona: string;
  /** 它的记忆（工作约定）；导出时用户勾选了才有 */
  memory?: string;
  skills: CardSkill[];
};

export class CardError extends Error {}

const MAX_TEXT = 3_000_000;
const MAX_SKILLS = 50;
/** Kaze 自己的头像是风纹，导入到别处时换成一片叶子，免得和那边的 Kaze 长得一样 */
const FALLBACK_AVATAR = '🍃';

export function buildCard(
  agent: AgentInfo,
  memory: MemoryService,
  skills: Skills,
  opts: { memory?: boolean; skills?: string[] },
): { card: AgentCard; skipped: string[] } {
  const skipped: string[] = [];
  const picked: CardSkill[] = [];
  for (const id of opts.skills ?? []) {
    const s = skills.find(id, true);
    if (!s) continue;
    const out = skills.exportFiles(s.id);
    skipped.push(...out.skipped.map((f) => `${s.name}/${f}`));
    picked.push({ name: s.name, description: s.description, files: out.files });
  }
  const mem = opts.memory ? memory.read('memory').trim() : '';
  return {
    card: {
      kind: CARD_KIND, version: 1, exportedAt: new Date().toISOString(),
      agent: { name: agent.name, avatar: agent.avatar, color: agent.color },
      persona: memory.read('persona').trim(),
      ...(mem ? { memory: mem } : {}),
      skills: picked,
    },
    skipped,
  };
}

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** 读角色卡文件并检查格式；不认识的字段丢掉 */
export function parseCard(text: string): AgentCard {
  if (text.length > MAX_TEXT) throw new CardError('这个文件太大了，不像是角色卡');
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    throw new CardError('这个文件不是 Kaze 的角色卡');
  }
  if (!raw || raw.kind !== CARD_KIND) throw new CardError('这个文件不是 Kaze 的角色卡');
  if (raw.version !== 1) throw new CardError('这张角色卡来自更新版本的 Kaze，请先升级再导入');
  const a = raw.agent as Record<string, unknown> | undefined;
  if (!a || !isStr(a.name, 64) || !isStr(raw.persona, 20_000)) throw new CardError('角色卡内容不完整');
  const skills: CardSkill[] = [];
  for (const s of Array.isArray(raw.skills) ? raw.skills.slice(0, MAX_SKILLS) : []) {
    const files = (s as CardSkill)?.files;
    if (!files || typeof files !== 'object' || !isStr(files['SKILL.md'], 200_000)) continue;
    const clean = Object.fromEntries(Object.entries(files).filter(([k, v]) => isStr(k, 200) && isStr(v, 200_000) && !k.includes('..') && !k.startsWith('/')));
    const meta = parseSkill(clean['SKILL.md']);
    skills.push({ name: meta.name || (isStr((s as CardSkill).name, 100) ? (s as CardSkill).name : '技能'), description: meta.description, files: clean });
  }
  return {
    kind: CARD_KIND, version: 1, exportedAt: isStr(raw.exportedAt, 40) ? raw.exportedAt : '',
    agent: {
      name: a.name,
      avatar: isStr(a.avatar, 16) ? a.avatar : '',
      color: isStr(a.color, 16) && /^#[0-9a-f]{3,8}$/i.test(a.color) ? a.color : '',
    },
    persona: raw.persona,
    ...(isStr(raw.memory, 20_000) && raw.memory.trim() ? { memory: raw.memory } : {}),
    skills,
  };
}

export type CardPreview = {
  name: string;
  /** 名字被占用时建议的新名字 */
  suggestedName: string;
  avatar: string; color: string; persona: string;
  memory: string | null;
  skills: { name: string; description: string; files: number; exists: boolean; warning: string | null }[];
};

/** 导入前给用户看：会得到一个什么样的 Agent、带了哪些技能，哪些技能已经有了、哪些看着可疑 */
export function previewCard(card: AgentCard, agents: Agents, skills: Skills): CardPreview {
  let suggestedName: string;
  try {
    suggestedName = agents.freeName(card.agent.name);
  } catch {
    suggestedName = agents.freeName('新的 Agent');
  }
  const have = new Set(skills.list().map((s) => s.name.toLowerCase()));
  return {
    name: card.agent.name, suggestedName,
    avatar: card.agent.avatar || FALLBACK_AVATAR, color: card.agent.color,
    persona: card.persona, memory: card.memory ?? null,
    skills: card.skills.map((s) => ({
      name: s.name, description: s.description, files: Object.keys(s.files).length,
      exists: have.has(s.name.toLowerCase()),
      warning: screen(Object.values(s.files).join('\n'))?.replace('记忆', '技能') ?? null,
    })),
  };
}

/**
 * 导入：新建 Agent，写人格；用户勾了的技能放进技能文件夹（同名的已有技能不覆盖）；勾了记忆就写进它的记忆。
 * 写不进去的（比如没连笔记文件夹、记忆超过上限）不算失败，放进 warnings 告诉用户。
 */
export function importCard(
  card: AgentCard,
  choice: { name: string; avatar?: string; color?: string; skills?: string[]; memory?: boolean },
  deps: { agents: Agents; skills: Skills; memoryOf: (a: AgentInfo) => MemoryService; vaultConnected: boolean; folderUsed: (folder: string) => boolean },
): { agent: AgentInfo; skills: string[]; warnings: string[] } {
  const name = checkAgentName(choice.name);
  const persona = /^名字[:：].*$/m.test(card.persona) ? card.persona.replace(/^名字[:：].*$/m, `名字：${name}`) : card.persona;
  const agent = deps.agents.create(
    { name, avatar: choice.avatar ?? (card.agent.avatar || FALLBACK_AVATAR), color: choice.color ?? card.agent.color, persona },
    deps.folderUsed,
  );
  const meta = { reason: `导入角色卡「${name}」`, tool: 'panel' as const, actor: 'user' as const };
  const warnings: string[] = [];
  const memory = deps.memoryOf(agent);
  if (deps.vaultConnected) {
    try {
      memory.replace('persona', persona, { ...meta, summary: `导入 Agent「${name}」的人格` });
    } catch {
      // 人格超过上限：先用数据库里的这份，用户之后在记忆面板里精简
    }
  }
  if (choice.memory && card.memory) {
    if (!deps.vaultConnected) warnings.push('还没连接笔记文件夹，它的记忆没有导入');
    else {
      try {
        // 标题「# 工作搭子 的记忆」跟着新名字改
        const md = card.memory.replace(/^# .+ 的记忆$/m, `# ${name} 的记忆`);
        memory.replace('memory', md, { ...meta, summary: `导入 Agent「${name}」的记忆` });
      } catch (e) {
        warnings.push(`它的记忆没有导入：${(e as Error).message}`);
      }
    }
  }
  const want = new Set((choice.skills ?? []).map((s) => s.toLowerCase()));
  const have = new Set(deps.skills.list().map((s) => s.name.toLowerCase()));
  const added: string[] = [];
  for (const s of card.skills) {
    if (!want.has(s.name.toLowerCase())) continue;
    if (have.has(s.name.toLowerCase())) {
      warnings.push(`已经有叫「${s.name}」的技能，保留了你原来的`);
      continue;
    }
    try {
      deps.skills.add(s.name, s.files, { reason: meta.reason, actor: 'user' });
      added.push(s.name);
      have.add(s.name.toLowerCase());
    } catch (e) {
      warnings.push(`技能「${s.name}」没有导入：${(e as Error).message}`);
    }
  }
  return { agent, skills: added, warnings };
}

/** 导出的文件名：工作搭子.kaze */
export function cardFileName(name: string): string {
  return `${name.replace(/[\\/:*?"<>|]/g, '').trim() || 'agent'}.${CARD_EXT}`;
}

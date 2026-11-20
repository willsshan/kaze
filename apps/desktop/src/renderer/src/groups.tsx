import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { AgentAvatar } from './agents.tsx';
import { api, type Agent, type DisplayMessage, type Group, type GroupMode, type GroupTemplate, type OrchestrateStage, type Skill, type StepStatus, type TaskPlan } from './api.ts';

// 群聊：群头像、新建群、群设置、@ 选人、接力到上限的卡片。

/** 群头像：成员头像叠在一起（最多三个） */
export function GroupAvatar({ group, agents, size = 30 }: { group: Pick<Group, 'members'>; agents: Agent[]; size?: number }) {
  const members = group.members.flatMap((id) => agents.find((a) => a.id === id) ?? []).slice(0, 3);
  // 一个人就是它自己的头像；几个人时缩小一点、依次压住一半
  const one = members.length <= 1;
  const small = one ? size : Math.round(size * 0.74);
  return (
    <span className="group-avatar" style={{ height: size }} aria-hidden>
      {members.map((a, i) => (
        <span key={a.id} className="ga" style={{ marginLeft: i ? -Math.round(small * 0.42) : 0, zIndex: 3 - i }}>
          <AgentAvatar agent={a} size={small} />
        </span>
      ))}
    </span>
  );
}

/** 名字（职位） */
export const nameOf = (a: Pick<Agent, 'name' | 'role'> | undefined) => (a ? (a.role ? `${a.name}（${a.role}）` : a.name) : '已离开的成员');

const MODES: { key: GroupMode; label: string; hint: string }[] = [
  { key: 'auto', label: '挑一个最合适的', hint: 'Kaze 用小模型判断该谁回答，最省钱' },
  { key: 'lead', label: '组长拆任务', hint: '组长只读规划拆步骤 → 成员隔离上下文执行 → 独立验收人挑刺把关，最后汇总' },
  { key: 'mention', label: '只回应 @ 的', hint: '没 @ 人就没人回答' },
  { key: 'all', label: '所有人', hint: '每个成员都说一次，最热闹也最贵' },
];

const folderName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** 当前群实际生效的组长 */
export function leaderOf(group: Pick<Group, 'leader'>, members: Agent[]): Agent | undefined {
  return (group.leader ? members.find((a) => a.id === group.leader) : undefined) ?? members[0];
}

/**
 * 新建群：先选模板（产品小组、写作工作室、开发小队，或从已有的 Agent 里挑），再填群名、勾成员；
 * 模板里还没有的成员会一起建好（列表里标「新建」）。
 */
export function GroupDialog({ agents, templates, skillNames = {}, onCreate, onClose }: {
  agents: Agent[]; templates: GroupTemplate[]; skillNames?: Record<string, string>;
  onCreate: (b: { name: string; members: string[]; roles: string[]; goal: string; workspace: string | null; mode: GroupMode }) => Promise<void>;
  onClose: () => void;
}) {
  const [tpl, setTpl] = useState<string>(templates[0]?.key ?? '');
  const t = templates.find((x) => x.key === tpl);
  const existing = (name: string) => agents.find((a) => a.name === name);
  const pick = (key: string) => {
    const next = templates.find((x) => x.key === key);
    setTpl(key);
    setName(next?.name ?? '');
    setGoal(next?.goal ?? '');
    setMode(next?.mode ?? 'auto');
    setRoles(new Set(next?.roles.map((r) => r.key) ?? []));
    setChosen(new Set(next ? next.roles.flatMap((r) => existing(r.name)?.id ?? []) : []));
  };
  const [name, setName] = useState(t?.name ?? '');
  const [goal, setGoal] = useState(t?.goal ?? '');
  const [mode, setMode] = useState<GroupMode>(t?.mode ?? 'auto');
  /** 模板里勾着的角色（没有同名 Agent 的会新建） */
  const [roles, setRoles] = useState<Set<string>>(new Set(t?.roles.map((r) => r.key) ?? []));
  /** 勾着的已有 Agent */
  const [chosen, setChosen] = useState<Set<string>>(new Set(t ? t.roles.flatMap((r) => existing(r.name)?.id ?? []) : []));
  const [workspace, setWorkspace] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newRoles = (t?.roles ?? []).filter((r) => !existing(r.name));
  const count = chosen.size + newRoles.filter((r) => roles.has(r.key)).length;
  const toggle = <T,>(set: Set<T>, v: T, apply: (s: Set<T>) => void) => {
    const next = new Set(set);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    apply(next);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onCreate({ name, members: [...chosen], roles: newRoles.filter((r) => roles.has(r.key)).map((r) => r.key), goal, workspace, mode });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog agent-dialog" role="dialog" aria-modal="true" aria-label="新建群">
        <div>
          <div className="dialog-title">新建群</div>
          <div className="muted small">把几个 Agent 拉进一个群，@ 谁谁就接活。每个成员带着自己的人格和记忆进群，彼此看不到对方的私人记忆。</div>
        </div>
        <div className="agent-field">
          <div className="agent-label">从哪个开始</div>
          <div className="agent-templates group-templates">
            {templates.map((x) => (
              <button key={x.key} className={`agent-template ${tpl === x.key ? 'on' : ''}`} onClick={() => pick(x.key)}>
                <span className="tpl-avatars">{x.roles.map((r) => <AgentAvatar key={r.key} agent={r} size={22} />)}</span>
                <span><b>{x.name}</b><span className="muted small">{x.intro}</span></span>
              </button>
            ))}
            <button className={`agent-template ${tpl === '' ? 'on' : ''}`} onClick={() => pick('')}>
              <span className="tpl-avatars"><span className="agent-avatar blank" style={{ width: 22, height: 22 }}>＋</span></span>
              <span><b>自己挑</b><span className="muted small">从已有的 Agent 里选</span></span>
            </button>
          </div>
        </div>
        <label className="agent-field">
          <span className="agent-label">群名</span>
          <input className="input" value={name} maxLength={16} placeholder="比如：产品小组" onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="agent-field">
          <span className="agent-label">成员（至少 2 个，按这个顺序发言）</span>
          <div className="card-list">
            {newRoles.map((r) => (
              <label key={r.key} className="card-item">
                <input type="checkbox" checked={roles.has(r.key)} onChange={() => toggle(roles, r.key, setRoles)} />
                <AgentAvatar agent={r} size={26} />
                <span>
                  <b>
                    {r.name}
                    <span className="role-tag">{r.role}</span>
                    <span className="new-tag">新建</span>
                    {!!r.skills?.length && (
                      <span className="skill-count-tag" title={`附带技能：${r.skills.map((id) => skillNames[id] ?? id).join('、')}`}>
                        {r.skills.length} 技能
                      </span>
                    )}
                  </b>
                  <span className="muted small">{r.intro}</span>
                </span>
              </label>
            ))}
            {agents.map((a) => (
              <label key={a.id} className="card-item">
                <input type="checkbox" checked={chosen.has(a.id)} onChange={() => toggle(chosen, a.id, setChosen)} />
                <AgentAvatar agent={a} size={26} />
                <span>
                  <b>
                    {a.name}
                    {a.role && <span className="role-tag">{a.role}</span>}
                    {!!a.skills?.length && (
                      <span className="skill-count-tag" title={`专属技能：${a.skills.map((id) => skillNames[id] ?? id).join('、')}`}>
                        {a.skills.length} 技能
                      </span>
                    )}
                  </b>
                  <span className="muted small">{a.sessions ? `${a.sessions} 个对话` : '还没有对话'}</span>
                </span>
              </label>
            ))}
          </div>
        </div>
        <label className="agent-field">
          <span className="agent-label">这个群做什么（可选，会写进群公告）</span>
          <input className="input" value={goal} maxLength={60} placeholder="比如：每周写一篇公众号文章" onChange={(e) => setGoal(e.target.value)} />
        </label>
        <div className="agent-field">
          <span className="agent-label">协作方式（没 @ 人时）</span>
          <div className="seg-ctl small">
            {MODES.map((m) => <button key={m.key} type="button" className={mode === m.key ? 'on' : ''} title={m.hint} onClick={() => setMode(m.key)}>{m.label}</button>)}
          </div>
          <span className="muted small">{MODES.find((m) => m.key === mode)?.hint}</span>
        </div>
        <div className="agent-field">
          <span className="agent-label">工作文件夹（可选：群里写的文档、原型、代码都放在这里）</span>
          <div className="group-folder">
            <span>{workspace ?? '不绑定：文件写进笔记文件夹'}</span>
            {workspace && <button className="link" onClick={() => setWorkspace(null)}>不绑定</button>}
            <button className="link" onClick={() => void window.kaze.pickFolder('选一个文件夹，群里的成员会在里面干活').then((p) => { if (p) setWorkspace(p); })}>{workspace ? '换一个' : '选择…'}</button>
          </div>
        </div>
        {error && <p className="error">{error}</p>}
        <div className="dialog-foot">
          <span className="muted small">{count < 2 ? '再选几个成员' : `${count} 位成员`}</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={onClose}>取消</button>
            <button className="btn-primary" disabled={busy || count < 2 || !name.trim()} onClick={() => void save()}>建群</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 群设置：成员和职位、专属技能、群公告、工作文件夹、没 @ 时谁回答、接力上限、删群 */
export function GroupSettings({ group, agents, skillNames = {}, onChanged, onAgentsChanged, onClose, onDelete, onOpenMember }: {
  group: Group; agents: Agent[]; skillNames?: Record<string, string>;
  onChanged: () => void; onAgentsChanged: () => void; onClose: () => void;
  onDelete: () => Promise<void>; onOpenMember: (id: string) => void;
}) {
  const [notice, setNotice] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [noticePath, setNoticePath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [allSkills, setAllSkills] = useState<Skill[]>([]);
  const [editingSkills, setEditingSkills] = useState<string | null>(null);
  const members = group.members.flatMap((id) => agents.find((a) => a.id === id) ?? []);
  const others = agents.filter((a) => !group.members.includes(a.id));
  useEffect(() => {
    void api.groupNotice(group.id).then((n) => { setNotice(n.content); setSaved(n.content); setNoticePath(n.path); }).catch(() => {});
    void api.skills().then((r) => setAllSkills(r.skills.filter((s) => !s.error && s.enabled))).catch(() => {});
  }, [group.id]);
  const skillLabel = (id: string) => allSkills.find((s) => s.id === id)?.name ?? skillNames[id] ?? id;
  const patch = async (b: Parameters<typeof api.updateGroup>[1]) => {
    setError(null);
    try {
      await api.updateGroup(group.id, b);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const saveNotice = async () => {
    if (notice === null) return;
    setError(null);
    try {
      await api.saveGroupNotice(group.id, notice);
      setSaved(notice);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const setRole = async (a: Agent, role: string) => {
    if (role.trim() === a.role) return;
    try {
      await api.updateAgent(a.id, { role });
      onAgentsChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const toggleSkill = async (a: Agent, skillId: string) => {
    const cur = a.skills ?? [];
    const next = cur.includes(skillId) ? cur.filter((x) => x !== skillId) : [...cur, skillId];
    setError(null);
    try {
      await api.updateAgent(a.id, { skills: next });
      onAgentsChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <aside className="group-drawer" aria-label="群设置">
      <div className="group-drawer-head">
        <div className="dialog-title">群设置 · {group.name}</div>
        <button className="icon-btn" aria-label="关闭" onClick={onClose}><svg width="12" height="12" viewBox="0 0 12 12"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg></button>
      </div>
      <div className="group-drawer-body">
        <section className="agent-field">
          <div className="agent-label row-label"><span>成员（{members.length}）</span><span>职位和技能点了就能改</span></div>
          {members.map((a) => {
            const picking = editingSkills === a.id;
            const attached = a.skills ?? [];
            return (
              <div key={a.id} className="member-block">
                <div className="member-row">
                  <AgentAvatar agent={a} size={30} />
                  <div className="member-text">
                    <b>{a.name}</b>
                    <input
                      key={`${a.id}-${a.role}`}
                      className="role-input" defaultValue={a.role} placeholder="写个职位，比如：设计师" maxLength={12} aria-label={`${a.name}的职位`}
                      onBlur={(e) => void setRole(a, e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
                    />
                  </div>
                  <button className={`mini-link ${picking ? 'on' : 'quiet'}`} onClick={() => setEditingSkills(picking ? null : a.id)}>
                    技能{attached.length ? `(${attached.length})` : ''}
                  </button>
                  <button className="mini-link" onClick={() => onOpenMember(a.id)}>私聊</button>
                  {members.length > 2 && <button className="mini-link quiet" onClick={() => void patch({ members: group.members.filter((m) => m !== a.id) })}>移出</button>}
                </div>
                {attached.length > 0 && !picking && (
                  <div className="member-skills">
                    {attached.map((id) => <span key={id} className="skill-pill">{skillLabel(id)}</span>)}
                  </div>
                )}
                {picking && (
                  <div className="member-skill-picker">
                    {allSkills.length ? allSkills.map((s) => (
                      <label key={s.id} className={`skill-pick-item ${attached.includes(s.id) ? 'on' : ''}`}>
                        <input type="checkbox" checked={attached.includes(s.id)} onChange={() => void toggleSkill(a, s.id)} />
                        <span><b>{s.name}</b><span className="muted small">{s.description}</span></span>
                      </label>
                    )) : <p className="muted small">还没有已启用的技能，去「技能与工具」安装。</p>}
                  </div>
                )}
              </div>
            );
          })}
          {others.length > 0 && (
            <select className="input" value="" aria-label="添加成员" onChange={(e) => { if (e.target.value) void patch({ members: [...group.members, e.target.value] }); }}>
              <option value="">＋ 添加成员…</option>
              {others.map((a) => <option key={a.id} value={a.id}>{nameOf(a)}</option>)}
            </select>
          )}
        </section>
        <section className="agent-field">
          <div className="agent-label row-label"><span>群公告</span><span>每个成员发言前都会看到</span></div>
          {noticePath === null && notice !== null ? (
            <p className="muted small">先在「设置 → 笔记文件夹」里连接一个文件夹，群公告存在里面。</p>
          ) : (
            <>
              <textarea className="input notice-input" value={notice ?? ''} spellCheck={false} onChange={(e) => setNotice(e.target.value)} />
              <div className="row-label">
                <span className="muted small">{noticePath}，改动能在「改动记录」里撤销</span>
                <button className="btn-outline small" disabled={notice === saved} onClick={() => void saveNotice()}>{notice === saved ? '已保存' : '保存'}</button>
              </div>
            </>
          )}
        </section>
        <section className="agent-field">
          <div className="agent-label">工作文件夹（新话题生效）</div>
          <div className="group-folder">
            <span title={group.workspace ?? ''}>{group.workspace ? folderName(group.workspace) : '不绑定：文件写进笔记文件夹'}</span>
            {group.workspace && <button className="link" onClick={() => void patch({ workspace: null })}>不绑定</button>}
            <button className="link" onClick={() => void window.kaze.pickFolder('选一个文件夹，群里的成员会在里面干活').then((p) => { if (p) void patch({ workspace: p }); })}>{group.workspace ? '换一个' : '选择…'}</button>
          </div>
        </section>
        <section className="agent-field">
          <div className="agent-label">没 @ 人时怎么协作</div>
          <div className="seg-ctl small wrap-seg">
            {MODES.map((m) => <button key={m.key} className={group.mode === m.key ? 'on' : ''} title={m.hint} onClick={() => void patch({ mode: m.key })}>{m.label}</button>)}
          </div>
          <span className="muted small">{MODES.find((m) => m.key === group.mode)?.hint}</span>
        </section>
        {group.mode === 'lead' && (
          <section className="agent-field">
            <div className="agent-label row-label"><span>组长与独立验收人</span><span>选手与裁判自动分离</span></div>
            <label className="lead-row">
              <span className="muted small">组长（只读规划与汇总）</span>
              <select className="input" value={group.leader ?? ''} aria-label="组长" onChange={(e) => void patch({ leader: e.target.value || null })}>
                <option value="">默认第一位（{members[0]?.name ?? '成员'}）</option>
                {members.map((a) => <option key={a.id} value={a.id}>{nameOf(a)}</option>)}
              </select>
            </label>
            <label className="lead-row">
              <span className="muted small">独立验收人（只读挑刺）</span>
              <select className="input" value={group.reviewer ?? ''} aria-label="独立验收人" onChange={(e) => void patch({ reviewer: e.target.value || null })}>
                <option value="">自动挑选（保证不是该步执行者）</option>
                {members.map((a) => <option key={a.id} value={a.id}>{nameOf(a)}</option>)}
              </select>
            </label>
          </section>
        )}
        <section className="agent-field">
          <div className="agent-label row-label"><span>一条消息最多接力几次</span><span>到了先停下来问你</span></div>
          <div className="stepper">
            <button className="btn-outline small" disabled={group.relayCap <= 2} aria-label="减少" onClick={() => void patch({ relayCap: group.relayCap - 1 })}>−</button>
            <b>{group.relayCap}</b><span className="muted">次</span>
            <button className="btn-outline small" disabled={group.relayCap >= 12} aria-label="增加" onClick={() => void patch({ relayCap: group.relayCap + 1 })}>+</button>
          </div>
        </section>
        {error && <p className="error">{error}</p>}
        <section className="agent-field">
          <button className="btn-danger-link" onClick={() => void onDelete()}>删除这个群</button>
        </section>
      </div>
    </aside>
  );
}

/**
 * 输入框里的 @ 选人：打 @ 弹出成员列表（第一项是 @所有人），上下键选、回车或 Tab 确认。
 * onKeyDown 返回 true 表示这个按键被选人用掉了。
 */
export function useMentions(members: Agent[], input: string, setInput: (v: string) => void, inputRef: RefObject<HTMLTextAreaElement | null>) {
  const [state, setState] = useState<{ start: number; query: string; sel: number } | null>(null);
  const options = useMemo(() => {
    if (!state) return [];
    const all = [{ id: 'all', name: '所有人', role: `${members.length} 位成员依次说一次`, agent: null as Agent | null }, ...members.map((a) => ({ id: a.id, name: a.name, role: a.role, agent: a }))];
    return all.filter((o) => o.name.startsWith(state.query) || (o.role ?? '').includes(state.query));
  }, [state, members]);
  const sync = () => {
    const el = inputRef.current;
    if (!el || !members.length) return setState(null);
    const before = el.value.slice(0, el.selectionStart ?? el.value.length);
    const m = /[@＠]([^\s@＠]*)$/.exec(before);
    setState(m ? { start: before.length - m[0].length, query: m[1], sel: 0 } : null);
  };
  const choose = (i: number) => {
    const el = inputRef.current;
    const o = options[i];
    if (!el || !state || !o) return;
    const end = el.selectionStart ?? input.length;
    const next = `${input.slice(0, state.start)}@${o.name} ${input.slice(end)}`;
    setInput(next);
    setState(null);
    const pos = state.start + o.name.length + 2;
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(pos, pos); });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!state || !options.length || e.nativeEvent.isComposing) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const d = e.key === 'ArrowDown' ? 1 : -1;
      setState({ ...state, sel: (state.sel + d + options.length) % options.length });
      return true;
    }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      choose(state.sel);
      return true;
    }
    if (e.key === 'Escape') {
      setState(null);
      return true;
    }
    return false;
  };
  const popup: ReactNode = state && options.length ? (
    <div className="mention-pop" role="listbox" aria-label="选择成员">
      {options.map((o, i) => (
        <button key={o.id} role="option" aria-selected={i === state.sel} className={i === state.sel ? 'on' : ''} onMouseDown={(e) => { e.preventDefault(); choose(i); }}>
          {o.agent ? <AgentAvatar agent={o.agent} size={24} /> : <span className="mention-all">@</span>}
          <span className="agent-item-text"><span className="agent-item-name">{o.name}</span><span className="muted small">{o.role}</span></span>
        </button>
      ))}
    </div>
  ) : null;
  return { popup, onKeyDown, sync, close: () => setState(null) };
}

/** 这条消息会发给谁（输入框上方一行小字） */
export function mentionHint(text: string, group: Group, members: Agent[]): ReactNode {
  if (!text.trim()) return null;
  if (/[@＠](所有人|全体|大家)/.test(text)) return '发给所有人：每人依次说一次';
  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  const hits: Agent[] = [];
  for (const m of text.matchAll(/[@＠]/g)) {
    const rest = text.slice((m.index ?? 0) + 1);
    const a = byLength.find((x) => rest.startsWith(x.name));
    if (a && !hits.includes(a)) hits.push(a);
  }
  if (hits.length) return <>发给 {hits.map((a, i) => <span key={a.id}>{i ? '、' : ''}<b>{a.name}</b></span>)}{hits.length > 1 ? '，按这个顺序回答' : ''}</>;
  if (group.mode === 'lead') {
    const lead = leaderOf(group, members);
    return <>没有 @ 人：由组长 <b>{lead?.name ?? '成员'}</b> 只读拆任务 → 成员隔离执行 → 独立验收</>;
  }
  return group.mode === 'auto' ? '没有 @ 人：Kaze 会挑一个最合适的成员回答'
    : group.mode === 'mention' ? '没有 @ 人：这个群设成了只回应 @ 的，没人会回答'
    : '没有 @ 人：所有人依次回答';
}

/** 消息里的 @名字 显示成带颜色的标签 */
export function withMentions(text: string, members: Agent[]): string {
  // 给 Markdown 用：换成带 data 属性的行内 code 不合适，这里只加粗，颜色由样式表按 .at 处理
  const names = [...members].sort((a, b) => b.name.length - a.name.length).map((a) => a.name);
  if (!names.length) return text;
  const re = new RegExp(`[@＠](所有人|${names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
  return text.replace(re, (m) => `**${m}**`);
}

/** 组长编排阶段标签 */
export function stageLabel(stage?: OrchestrateStage, stepTitle?: string): string | null {
  switch (stage) {
    case 'plan': return '只读规划';
    case 'work': return stepTitle ? `隔离执行 · ${stepTitle}` : '隔离执行';
    case 'rework': return stepTitle ? `打回返工 · ${stepTitle}` : '打回返工';
    case 'review': return stepTitle ? `独立验收 · ${stepTitle}` : '独立验收';
    case 'summary': return '组长汇总';
    default: return null;
  }
}

const STEP_BADGE: Record<StepStatus, { text: string; cls: string }> = {
  pending: { text: '待执行', cls: 'pending' },
  running: { text: '执行中', cls: 'running' },
  reviewing: { text: '验收中', cls: 'reviewing' },
  rework: { text: '返工中', cls: 'rework' },
  passed: { text: '已通过', cls: 'passed' },
  failed: { text: '未通过', cls: 'failed' },
  stopped: { text: '已停止', cls: 'stopped' },
};

const PLAN_STATE: Record<TaskPlan['status'], string> = {
  running: '协作进行中',
  done: '全部验收通过',
  partial: '已完成（含待确认项）',
  stopped: '已停止',
};

/** 组长拆解的任务编排看板卡片 */
export function PlanCard({ plan, leader, agents }: { plan: TaskPlan; leader?: Agent; agents: Agent[] }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const who = (id?: string) => (id ? agents.find((a) => a.id === id) : undefined);
  const doneCount = plan.steps.filter((s) => s.status === 'passed').length;
  return (
    <div className={`plan-card state-${plan.status}`}>
      <div className="plan-head">
        <div className="plan-head-left">
          <AgentAvatar agent={leader} size={22} />
          <span className="plan-title">组长 {leader?.name ?? '成员'} 拆解的任务单</span>
          <span className={`plan-state ${plan.status}`}>{PLAN_STATE[plan.status]}</span>
        </div>
        <span className="muted small">验收通过 {doneCount} / {plan.steps.length}</span>
      </div>
      <div className="plan-goal">{plan.goal}</div>
      <div className="plan-steps">
        {plan.steps.map((s, i) => {
          const worker = who(s.assignee);
          const rev = who(s.reviewer);
          const badge = STEP_BADGE[s.status] ?? STEP_BADGE.pending;
          const expanded = !!open[s.id];
          return (
            <div key={s.id} className={`plan-step st-${badge.cls}`}>
              <button
                type="button"
                className="plan-step-row"
                onClick={() => setOpen((o) => ({ ...o, [s.id]: !o[s.id] }))}
                aria-expanded={expanded}
              >
                <span className="plan-num">{i + 1}</span>
                <span className="plan-step-title">{s.title}</span>
                <span className="plan-who">
                  <AgentAvatar agent={worker} size={18} />
                  <span>{worker?.name ?? '成员'}</span>
                  {rev && <span className="muted small">· 验：{rev.name}</span>}
                </span>
                <span className={`plan-badge ${badge.cls}`}>{badge.text}{s.reworks ? ` ×${s.reworks}` : ''}</span>
              </button>
              {expanded && (
                <div className="plan-step-detail">
                  <div className="plan-detail-task">{s.task}</div>
                  <div className="plan-detail-label">验收标准</div>
                  <ul>{s.criteria.map((c, j) => <li key={j}>{c}</li>)}</ul>
                  {s.verdict && (
                    <div className={`plan-detail-verdict ${s.status === 'passed' ? 'ok' : 'warn'}`}>
                      验收结论：{s.verdict}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** 独立验收结果卡片 */
export function ReviewCard({ reviewer, worker, review }: {
  reviewer?: Agent;
  worker?: Agent;
  review: NonNullable<DisplayMessage['review']>;
}) {
  return (
    <div className={`review-card ${review.pass ? 'pass' : 'fail'}`}>
      <div className="review-head">
        <AgentAvatar agent={reviewer} size={20} />
        <b>{reviewer?.name ?? '验收人'}</b>
        <span className="muted small">独立验收 · {review.stepTitle}{worker ? `（${worker.name}）` : ''}</span>
        <span className={`review-badge ${review.pass ? 'pass' : 'fail'}`}>
          {review.pass ? '验收通过' : `打回修改${review.attempt > 1 ? `（第 ${review.attempt} 次）` : ''}`}
        </span>
      </div>
      <div className="review-summary">{review.summary}</div>
      {!review.pass && review.issues.length > 0 && (
        <ul className="review-issues">
          {review.issues.map((issue, idx) => <li key={idx}>{issue}</li>)}
        </ul>
      )}
    </div>
  );
}

/** 接力到上限：继续还是先到这里 */
export function RelayCard({ count, next, done, busy, onContinue, onEnd }: {
  count: string; next: Agent | undefined; done?: string; busy: boolean; onContinue: () => void; onEnd: () => void;
}) {
  return (
    <div className="relay-card">
      <p>{count}了，先停一下。{next ? <>下一个是 <b>{next.name}</b>，要继续吗？</> : '要继续吗？'}</p>
      {done ? <span className="muted small">{done}</span> : (
        <span className="relay-actions">
          <button className="btn-primary small" disabled={busy} onClick={onContinue}>继续接力</button>
          <button className="btn-outline small" disabled={busy} onClick={onEnd}>先到这里</button>
        </span>
      )}
    </div>
  );
}

/** 群聊话题的空白页：成员是谁、各自专属技能、怎么用，几个可以直接点的开头 */
export function GroupWelcome({ group, members, skillNames = {}, folder, onPick, onFolder }: {
  group: Group; members: Agent[]; skillNames?: Record<string, string>;
  folder?: string | null;
  onPick: (text: string) => void;
  onFolder?: () => void;
}) {
  const first = members[0]?.name ?? '';
  const lead = leaderOf(group, members);
  const reviewer = group.reviewer ? members.find((a) => a.id === group.reviewer) : undefined;
  const isCoding = group.mode === 'lead' && members.some((m) => /前端|后端|测试|开发|技术负责人|审查/.test(m.role));
  const showRoster = group.mode === 'lead' || members.some((m) => (m.skills?.length ?? 0) > 0);
  const ideas = isCoding
    ? [
        '先熟悉当前项目结构，然后规划并实现一个新功能（自动分工 + 独立验收）：',
        '帮我排查并修复一个 Bug，补齐自动化测试并做代码审查：',
        '给当前代码库做一次架构、性能与安全巡检，输出按优先级排序的改造方案',
      ]
    : group.mode === 'lead'
      ? [
          '帮我把这个需求拆成任务，分工完成并独立验收：',
          '先调研当前目录结构，规划一下重构步骤再动手',
          '@所有人 先各自介绍一下你们在这个小队里负责什么',
        ]
      : [
          '@所有人 先各自说说你们能帮我做什么',
          first ? `@${first} 我想做一件事，你先帮我理清楚` : '',
          '这件事大概要多久？',
        ].filter(Boolean);
  return (
    <div className="welcome">
      <div className="welcome-mark"><GroupAvatar group={group} agents={members} size={60} /></div>
      <h2 className="welcome-title">{group.name}</h2>
      <p className="welcome-sub">
        {group.mode === 'lead'
          ? `直接说目标：组长 ${lead?.name ?? '成员'} 只读拆解任务，成员在各自隔离上下文里执行，再由独立验收人${reviewer ? `（${reviewer.name}）` : ''}逐项把关。@ 某人则直接单独找他。`
          : `${members.map((a) => nameOf(a)).join('、')}。@ 谁谁就接活；不 @ 的话，Kaze 挑最合适的一个人回答；成员说完可以 @ 下一个接着做。`}
      </p>
      {showRoster && (
        <div className="team-roster">
          {members.map((a) => {
            const isLead = group.mode === 'lead' && a.id === lead?.id;
            const isRev = group.mode === 'lead' && a.id === reviewer?.id;
            return (
              <div key={a.id} className="team-card">
                <div className="team-card-head">
                  <AgentAvatar agent={a} size={26} />
                  <div className="team-card-title">
                    <span className="team-card-name">
                      <b>{a.name}</b>
                      {isLead && <span className="team-badge lead">组长</span>}
                      {isRev && <span className="team-badge rev">验收</span>}
                    </span>
                    {a.role && <span className="muted small">{a.role}</span>}
                  </div>
                </div>
                {!!a.skills?.length && (
                  <div className="team-card-skills">
                    {a.skills.map((id) => <span key={id} className="skill-pill">{skillNames[id] ?? id}</span>)}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {onFolder && !folder && (
        <div className="team-folder-tip">
          <span className="muted small">还没绑定代码目录，绑定后成员可以直接读代码、改文件和跑测试</span>
          <button className="link" onClick={onFolder}>选项目文件夹…</button>
        </div>
      )}
      <div className="suggestions">
        {ideas.map((t, i) => <button key={t} className="suggestion" style={{ animationDelay: `${200 + i * 60}ms` }} onClick={() => onPick(t)}>{t}</button>)}
      </div>
    </div>
  );
}

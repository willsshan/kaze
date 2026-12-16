import { useEffect, useRef, useState } from 'react';
import { useDialogFocus } from './interaction.ts';
import { KazeMark } from './brand.tsx';
import { PrismMark } from './prism.tsx';
import { Chibi, type ChibiState } from './chibi.tsx';
import { useUi } from './theme.tsx';
import { api, type Agent, type AgentTemplate, type CardPreview, type Skill } from './api.ts';

// 多个 Agent：头像、新建和编辑的弹窗。切换在最左边的窄栏里（rail.tsx）。

/** Kaze 自己用风纹头像；别的 Agent 是一个 emoji 放在淡色圆里 */
export function AgentAvatar({ agent, size = 28, className = '', state = 'idle' }: { agent: Pick<Agent, 'avatar' | 'color' | 'name'> | null | undefined; size?: number; className?: string; state?: ChibiState }) {
  const ui = useUi();
  if (ui.theme === 'sora') return <Chibi agent={agent} size={size} className={className} state={state} />;
  if (!agent?.avatar) {
    const Mark = ui.theme === 'prism' ? PrismMark : KazeMark;
    return <Mark size={size} className={className} />;
  }
  const color = agent.color || 'var(--accent)';
  return (
    <span
      className={`agent-avatar ${className}`}
      style={{ width: size, height: size, fontSize: Math.round(size * 0.55), background: `color-mix(in srgb, ${color} 18%, var(--surface))`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 35%, transparent)` }}
      aria-hidden
    >
      {agent.avatar}
    </span>
  );
}

const EMOJIS = ['🌿', '☕', '✍️', '📚', '🧭', '🎨', '🍳', '🏃', '💼', '🧪', '🎧', '🌙', '🦊', '🐱', '🐳', '🌸', '🍀', '⭐', '🔧', '💡', '📷', '✈️', '🎮', '🧘'];
const COLORS = ['#c0673e', '#7e9c82', '#a8691b', '#8a5a8c', '#4f7a9a', '#9a4f5f'];

/**
 * 新建或编辑 Agent。新建时先选一个模板（决定人格的初稿），名字、头像、颜色都能改；
 * 编辑时能改名字和头像，人格在「记忆 → 人格」里改；Kaze 以外的可以删除。
 */
export function AgentDialog({ agent, templates, onSave, onDelete, onEditPersona, onExport, onClose }: {
  agent: Agent | null; templates: AgentTemplate[];
  onSave: (b: { name: string; role: string; avatar: string; color: string; template?: string; skills?: string[] }) => Promise<void>;
  onDelete?: () => Promise<void>;
  onEditPersona?: () => void;
  onExport?: () => void;
  onClose: () => void;
}) {
  const creating = !agent;
  const [template, setTemplate] = useState<string>(templates[0]?.key ?? '');
  const first = templates[0];
  const [name, setName] = useState(agent?.name ?? first?.name ?? '');
  const [role, setRole] = useState(agent?.role ?? '');
  const [avatar, setAvatar] = useState(agent ? agent.avatar : first?.avatar ?? EMOJIS[0]);
  const [color, setColor] = useState(agent ? agent.color : first?.color ?? COLORS[0]);
  const [allSkills, setAllSkills] = useState<Skill[]>([]);
  const [skills, setSkills] = useState<string[]>(agent?.skills ?? []);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog, onClose, busy);
  const [error, setError] = useState<string | null>(null);
  const isKaze = !!agent?.isDefault;

  useEffect(() => {
    if (creating) return;
    void api.skills().then((r) => setAllSkills(r.skills.filter((s) => !s.error && s.enabled))).catch(() => {});
  }, [creating]);

  const toggleSkill = (id: string) => {
    setSkills((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };

  const pickTemplate = (key: string) => {
    const t = templates.find((x) => x.key === key);
    setTemplate(key);
    // 名字还是上一个模板的（用户没自己改）就跟着换
    const prev = templates.find((x) => x.key === template);
    if (t && (!name.trim() || name === prev?.name)) setName(t.name);
    if (t) { setAvatar(t.avatar); setColor(t.color); }
    if (!t && (!name.trim() || name === prev?.name)) setName('');
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await onSave({ name, role, avatar, color, ...(creating ? (template ? { template } : {}) : { skills }) });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) onClose(); }}>
      <div ref={dialog} className="dialog agent-dialog" role="dialog" aria-modal="true" aria-label={creating ? '新建 Agent' : `编辑「${agent.name}」`}>
        <div className="dialog-head">
          <AgentAvatar agent={isKaze ? agent : { avatar: avatar || '🙂', color, name }} size={40} />
          <div>
            <div className="dialog-title">{creating ? '新建一个 Agent' : `编辑「${agent.name}」`}</div>
            <div className="muted small">{creating ? '它有自己的人格、记忆、对话和定时任务；「关于我」所有 Agent 共享，不用重新介绍自己' : isKaze ? 'Kaze 是默认的 Agent，可以改名字，不能删除' : '名字和头像随时能改，记忆不会丢'}</div>
          </div>
        </div>
        {creating && (
          <div className="agent-field">
            <div className="agent-label">从哪个开始</div>
            <div className="agent-templates">
              {templates.map((t) => (
                <button key={t.key} className={`agent-template ${template === t.key ? 'on' : ''}`} onClick={() => pickTemplate(t.key)}>
                  <AgentAvatar agent={t} size={26} />
                  <span><b>{t.name}</b><span className="muted small">{t.intro}</span></span>
                </button>
              ))}
              <button className={`agent-template ${template === '' ? 'on' : ''}`} onClick={() => pickTemplate('')}>
                <span className="agent-avatar blank" style={{ width: 26, height: 26 }}>＋</span>
                <span><b>从空白开始</b><span className="muted small">只有基本的说话方式，人格之后在「记忆 → 人格」里自己写</span></span>
              </button>
            </div>
          </div>
        )}
        <label className="agent-field">
          <span className="agent-label">名字</span>
          <input className="input" value={name} maxLength={16} autoFocus={!creating} placeholder="比如：工作搭子" onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim()) void save(); }} />
        </label>
        <label className="agent-field">
          <span className="agent-label">职位（可选：群聊里显示在名字旁边，也用来判断一个问题该谁回答）</span>
          <input className="input" value={role} maxLength={12} placeholder="比如：产品经理、设计师" onChange={(e) => setRole(e.target.value)} />
        </label>
        {!isKaze && (
          <div className="agent-field">
            <span className="agent-label">头像</span>
            <div className="emoji-grid">
              {EMOJIS.map((e) => (
                <button key={e} className={`emoji ${avatar === e ? 'on' : ''}`} onClick={() => setAvatar(e)} aria-label={e}>{e}</button>
              ))}
            </div>
            <div className="color-row">
              {COLORS.map((c) => (
                <button key={c} className={`swatch ${color === c ? 'on' : ''}`} style={{ background: c }} onClick={() => setColor(c)} aria-label={`颜色 ${c}`} />
              ))}
            </div>
          </div>
        )}
        {!creating && allSkills.length > 0 && (
          <details className="agent-field card-details">
            <summary className="agent-label">专属技能（已选 {skills.filter((id) => allSkills.some((s) => s.id === id)).length} 个，干活时优先启用）</summary>
            <div className="card-list">
              {allSkills.map((s) => (
                <label key={s.id} className="card-item">
                  <input type="checkbox" checked={skills.includes(s.id)} onChange={() => toggleSkill(s.id)} />
                  <span><b>{s.name}</b><span className="muted small">{s.description}</span></span>
                </label>
              ))}
            </div>
          </details>
        )}
        {!creating && onEditPersona && (
          <p className="muted small">说话方式、擅长什么写在人格里：<button className="link" onClick={onEditPersona}>去「记忆 → 人格」改</button></p>
        )}
        {!creating && onExport && (
          <p className="muted small">想在另一台电脑上用它，或者分享给朋友：<button className="link" onClick={onExport}>导出角色卡</button></p>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-foot">
          {!creating && !isKaze && onDelete ? (
            <button className="btn-danger-link" disabled={busy} onClick={() => void onDelete()}>删除这个 Agent</button>
          ) : <span />}
          <div className="dialog-actions">
            <button className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
            <button className="btn-primary" disabled={busy || !name.trim()} onClick={() => void save()}>{creating ? '创建' : '保存'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

/** 记忆文件里有没有真正的条目（不只是标题） */
const hasItems = (md: string) => /^\s*-\s+\S/m.test(md);

/**
 * 导出角色卡：人格、名字、头像一定带上；技能和它的记忆由用户勾选。
 * 「关于我」是用户自己的信息，日记是用户的生活，这两样不导出。
 */
export function CardExportDialog({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const dialog = useRef<HTMLDivElement>(null);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(agent.skills ?? []));
  const [memory, setMemory] = useState<string | null>(null);
  const [withMemory, setWithMemory] = useState(false);
  const [busy, setBusy] = useState(false);
  useDialogFocus(dialog, onClose, busy);
  const [saved, setSaved] = useState<{ path: string; skipped: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api.skills().then((r) => {
      const valid = r.skills.filter((s) => !s.error);
      setSkills(valid);
      const ids = new Set(valid.map((s) => s.id));
      setPicked((prev) => new Set([...prev].filter((id) => ids.has(id))));
    }).catch(() => {});
    void api.memory(agent.id).then((m) => setMemory(m.available && hasItems(m.files.memory.content) ? m.files.memory.content : null)).catch(() => {});
  }, [agent.id]);
  const toggle = (id: string) => {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.exportCard(agent.id, { memory: withMemory, skills: [...picked] });
      const path = await window.kaze.saveCard(r.fileName, r.text);
      if (path) setSaved({ path, skipped: r.skipped });
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };

  return (
    <div className="overlay" onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) onClose(); }}>
      <div ref={dialog} className="dialog agent-dialog" role="dialog" aria-modal="true" aria-label={`导出「${agent.name}」的角色卡`}>
        <div className="dialog-head">
          <AgentAvatar agent={agent} size={40} />
          <div>
            <div className="dialog-title">导出「{agent.name}」的角色卡</div>
            <div className="muted small">存成一个 .kaze 文件，在另一台电脑的 Kaze 里「导入角色卡」就能用</div>
          </div>
        </div>
        {saved ? (
          <>
            <p>已保存到 <code className="card-path">{saved.path}</code></p>
            {saved.skipped.length > 0 && <p className="muted small">技能里这些不是文字的文件没有放进去：{saved.skipped.join('、')}</p>}
            <div className="dialog-foot">
              <button className="link" onClick={() => void window.kaze.showFile(saved.path)}>在文件夹中显示</button>
              <button className="btn-primary" onClick={onClose}>完成</button>
            </div>
          </>
        ) : (
          <>
            <div className="agent-field">
              <span className="agent-label">一定会带上</span>
              <p className="small">名字、头像和人格（说话方式、擅长什么）。你的「关于我」和日记<b>不会</b>导出。</p>
            </div>
            <div className="agent-field">
              <span className="agent-label">一起带上的技能（所有 Agent 共用，选和它有关的）</span>
              {skills.length ? (
                <div className="card-list">
                  {skills.map((s) => (
                    <label key={s.id} className="card-item">
                      <input type="checkbox" checked={picked.has(s.id)} onChange={() => toggle(s.id)} />
                      <span><b>{s.name}</b><span className="muted small">{s.description}</span></span>
                    </label>
                  ))}
                </div>
              ) : <p className="muted small">还没有技能</p>}
            </div>
            <div className="agent-field">
              <span className="agent-label">它的记忆</span>
              {memory === null ? <p className="muted small">它还没有记下什么工作约定</p> : (
                <>
                  <label className="check">
                    <input type="checkbox" checked={withMemory} onChange={(e) => setWithMemory(e.target.checked)} />
                    附带它的记忆（工作约定、习惯做法）
                  </label>
                  {withMemory && (
                    <>
                      <p className="card-warn small">记忆里可能有你的私人信息。拿到这个文件的人都能看到下面这些内容，分享给别人前请看一遍。</p>
                      <pre className="card-preview">{memory.trim()}</pre>
                    </>
                  )}
                </>
              )}
            </div>
            {error && <p className="error">{error}</p>}
            <div className="dialog-foot">
              <span />
              <div className="dialog-actions">
                <button className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
                <button className="btn-primary" disabled={busy} onClick={() => void save()}>导出…</button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** 导入角色卡：先看清楚会得到一个什么样的 Agent、带了哪些技能，再导入 */
export function CardImportDialog({ text, preview, onDone, onClose }: {
  text: string; preview: CardPreview;
  onDone: (agent: Agent, warnings: string[]) => void; onClose: () => void;
}) {
  const [name, setName] = useState(preview.suggestedName);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(preview.skills.filter((s) => !s.exists && !s.warning).map((s) => s.name)));
  const [withMemory, setWithMemory] = useState(true);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog, onClose, busy);
  const [error, setError] = useState<string | null>(null);
  const renamed = preview.suggestedName !== preview.name;
  const toggle = (n: string) => {
    const next = new Set(picked);
    if (next.has(n)) next.delete(n);
    else next.add(n);
    setPicked(next);
  };
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.importCard({ text, name, skills: [...picked], memory: withMemory && !!preview.memory });
      onDone(r.agent, r.warnings);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onMouseDown={(e) => { if (!busy && e.target === e.currentTarget) onClose(); }}>
      <div ref={dialog} className="dialog agent-dialog" role="dialog" aria-modal="true" aria-label="导入角色卡">
        <div className="dialog-head">
          <AgentAvatar agent={{ avatar: preview.avatar, color: preview.color, name }} size={40} />
          <div>
            <div className="dialog-title">导入角色卡「{preview.name}」</div>
            <div className="muted small">导入后是一个新的 Agent，有自己的对话；「关于我」用你这台电脑上的</div>
          </div>
        </div>
        <label className="agent-field">
          <span className="agent-label">名字{renamed && `（已经有叫「${preview.name}」的了，换了一个）`}</span>
          <input className="input" value={name} maxLength={16} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && name.trim()) void save(); }} />
        </label>
        <details className="agent-field card-details">
          <summary className="agent-label">它的人格</summary>
          <pre className="card-preview">{preview.persona.trim()}</pre>
        </details>
        {preview.skills.length > 0 && (
          <div className="agent-field">
            <span className="agent-label">带来的技能</span>
            <div className="card-list">
              {preview.skills.map((s) => (
                <label key={s.name} className={`card-item ${s.exists ? 'off' : ''}`}>
                  <input type="checkbox" disabled={s.exists} checked={!s.exists && picked.has(s.name)} onChange={() => toggle(s.name)} />
                  <span>
                    <b>{s.name}</b>
                    <span className="muted small">{s.exists ? '你已经有同名的技能了，保留你自己的' : s.description}</span>
                    {s.warning && !s.exists && <span className="card-warn small">{s.warning}。确认是你信任的人给的再勾选。</span>}
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}
        {preview.memory && (
          <div className="agent-field">
            <label className="check">
              <input type="checkbox" checked={withMemory} onChange={(e) => setWithMemory(e.target.checked)} />
              导入它的记忆（工作约定、习惯做法）
            </label>
            {withMemory && <pre className="card-preview">{preview.memory.trim()}</pre>}
          </div>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-foot">
          <span />
          <div className="dialog-actions">
            <button className="btn-outline" disabled={busy} onClick={onClose}>取消</button>
            <button className="btn-primary" disabled={busy || !name.trim()} onClick={() => void save()}>导入</button>
          </div>
        </div>
      </div>
    </div>
  );
}

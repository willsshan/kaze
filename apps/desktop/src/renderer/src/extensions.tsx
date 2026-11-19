import { useCallback, useEffect, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { isMac } from './platform.ts';
import { api, formatTokens, type McpServerConfig, type McpStatus, type Skill, type SkillCategory, type SkillPresetView } from './api.ts';

// 「技能与工具」页：技能教 Kaze 做一类事，MCP 让 Kaze 连上别的软件和服务。
type Tab = 'skills' | 'mcp';

export function Extensions() {
  const [tab, setTab] = useState<Tab>('skills');
  const [counts, setCounts] = useState({ skills: 0, mcp: 0 });
  // 回调要保持同一个引用，否则子面板每次刷新数量都会触发重新加载，变成死循环
  const countSkills = useCallback((n: number) => setCounts((c) => (c.skills === n ? c : { ...c, skills: n })), []);
  const countMcp = useCallback((n: number) => setCounts((c) => (c.mcp === n ? c : { ...c, mcp: n })), []);
  return (
    <div className="ext">
      <div className="ext-head">
        <div className="drag page-drag" />
        <h1>技能与工具</h1>
        <p className="muted">技能是写给 Kaze 的做事说明书；MCP 工具让 Kaze 能连上别的软件和服务。两样都可以随时开关。</p>
        <div className="tabs">
          <button className={`tab ${tab === 'skills' ? 'active' : ''}`} onClick={() => setTab('skills')}>技能<span className="tab-count">{counts.skills}</span></button>
          <button className={`tab ${tab === 'mcp' ? 'active' : ''}`} onClick={() => setTab('mcp')}>MCP 工具<span className="tab-count">{counts.mcp}</span></button>
        </div>
      </div>
      <div className="ext-body">
        <div hidden={tab !== 'skills'}><SkillsPanel onCount={countSkills} /></div>
        <div hidden={tab !== 'mcp'}><McpPanel onCount={countMcp} /></div>
      </div>
    </div>
  );
}

export function Toggle({ on, disabled, onChange, label }: { on: boolean; disabled?: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={label}
      disabled={disabled}
      className={`switch ${on ? 'on' : ''}`}
      onClick={(e) => { e.stopPropagation(); onChange(!on); }}
    >
      <span />
    </button>
  );
}

// ---------------- 技能 ----------------

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) as string; } catch { return s.slice(1, -1); }
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

function parseSkill(text: string) {
  const clean = text.replace(/^\uFEFF/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(clean);
  const meta: Record<string, string> = {};
  if (m) {
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim() || /^\s*#/.test(line)) continue;
      const kv = /^([A-Za-z_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      const raw = kv[2].trim();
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
  return { name: meta.name ?? '', description: meta.description ?? '', body: (m ? clean.slice(m[0].length) : clean).trim() };
}

const PRESET_CATS: ('全部' | SkillCategory)[] = ['全部', '代码工程', '安全与质量', '运维与数据'];

const SKILL_EXAMPLE = {
  name: '写周报',
  description: '用户让我写周报、总结这周工作时使用',
  body: '1. 用 search 找这周（周一到今天）的笔记和对话。\n2. 按「本周完成 / 进行中 / 遇到的问题 / 下周计划」四段整理，每段不超过 5 条。\n3. 每条后面用括号注明来自哪篇笔记。\n4. 写完问用户要不要存到笔记里。',
};

function SkillsPanel({ onCount }: { onCount: (n: number) => void }) {
  const [data, setData] = useState<{ dir: string; skills: Skill[]; resident: number; presets: SkillPresetView[] } | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; name: string; description: string; body: string } | null>(null);
  const [preview, setPreview] = useState<SkillPresetView | null>(null);
  const [cat, setCat] = useState<'全部' | SkillCategory>('全部');
  const [installing, setInstalling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const d = await api.skills();
      setData(d);
      onCount(d.skills.length);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [onCount]);
  useEffect(() => { void reload(); }, [reload]);

  const run = async (f: () => Promise<unknown>) => {
    setError(null);
    try {
      await f();
      await reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const importFolder = () => run(async () => {
    const dir = await window.kaze.pickFolder('选择技能文件夹（里面有 SKILL.md，或含 skills/ 子目录）');
    if (!dir) return;
    const added = await api.createSkill({ importFrom: dir });
    setFlash(added[0]?.id ?? null);
  });
  const installPresets = async (ids: string[], key: string) => {
    setInstalling(key);
    await run(async () => {
      const added = await api.createSkill({ presets: ids });
      if (added[0]) setFlash(added[0].id);
    });
    setInstalling(null);
  };
  const editById = async (id: string) => {
    setError(null);
    try {
      const { content } = await api.skill(id);
      setEditing({ id, ...parseSkill(content) });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!data) return error ? <p className="error">{error}</p> : null;
  const on = data.skills.filter((s) => s.enabled && !s.error).length;
  const presets = data.presets ?? [];
  const visiblePresets = cat === '全部' ? presets : presets.filter((p) => p.category === cat);
  const pendingPresets = visiblePresets.filter((p) => !p.installed);

  return (
    <>
      <div className="ext-bar">
        <div className="ext-stat">
          <strong>{on}</strong> / {data.skills.length} 个启用
          <span className="dot-sep" />
          常驻约 <strong>{formatTokens(data.resident)}</strong> token
          <span className="muted small">　每个技能平时只占一行说明，用到时才读全文</span>
        </div>
        <span className="spacer" />
        <button className="btn-outline" onClick={() => void window.kaze.openFolder(data.dir)}>打开技能文件夹</button>
        <button className="btn-outline" onClick={() => void importFolder()}>导入文件夹</button>
        <button className="btn-primary" onClick={() => setEditing({ id: null, name: '', description: '', body: '' })}>＋ 新建技能</button>
      </div>
      {error && <p className="error">{error}</p>}

      {!data.skills.length ? (
        <div className="ext-empty">
          <div className="ext-empty-icon">
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M6 3.5h9l3 3V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 6 20Z" /><path d="M14.5 3.5V7h3.5M9 11h6M9 14.5h6M9 18h3" /></svg>
          </div>
          <h3>还没有技能</h3>
          <p className="muted">技能就是一份说明书：告诉 Kaze「遇到什么事，按什么步骤做」。可以从下面的 ECC 精选库按需一键安装，<br />也可以直接导入 affaan-m/ECC、Claude 或其他 Agent 的技能文件夹（带 SKILL.md 或 skills/ 子目录）。</p>
          <div className="actions" style={{ justifyContent: 'center' }}>
            <button className="btn-outline" onClick={() => setEditing({ id: null, ...SKILL_EXAMPLE })}>从示例「写周报」开始</button>
            <button className="btn-outline" onClick={() => void importFolder()}>导入文件夹</button>
          </div>
        </div>
      ) : (
        <div className="skill-grid">
          {data.skills.map((s, i) => (
            <div key={s.id} className={`skill-card ${s.enabled && !s.error ? '' : 'off'} ${flash === s.id ? 'flash' : ''}`} style={{ animationDelay: `${i * 35}ms` }}>
              <div className="skill-top">
                <div className="skill-icon">{Array.from(s.name)[0]?.toUpperCase()}</div>
                <div className="skill-title">
                  <div className="skill-name">{s.name}</div>
                  <div className="muted small">{s.files.length ? `附带 ${s.files.length} 个文件 · ` : ''}全文约 {formatTokens(s.bodyTokens)} token</div>
                </div>
                <Toggle on={s.enabled && !s.error} disabled={!!s.error} label={s.enabled ? '停用' : '启用'} onChange={(v) => void run(() => api.updateSkill(s.id, { enabled: v }))} />
              </div>
              <p className="skill-desc">{s.description || <span className="muted">（没有说明）</span>}</p>
              {s.error && <div className="ext-warn">{s.error}</div>}
              <div className="skill-foot">
                <button className="link small" onClick={() => void editById(s.id)}>编辑</button>
                <button className="link small" onClick={() => void window.kaze.openFolder(s.dir)}>打开文件夹</button>
                <span className="spacer" />
                <button className="link small danger" onClick={() => { if (confirm(`删除技能「${s.name}」？文件夹会一起删除。`)) void run(() => api.deleteSkill(s.id)); }}>删除</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {presets.length > 0 && (
        <section className="preset-section">
          <div className="preset-head">
            <div>
              <h2>精选技能库 <span className="preset-source">affaan-m/ECC · MIT</span></h2>
              <p className="muted small">精选适合在 Kaze 里写代码、连服务器、改数据库的工作流技能，已按 Kaze 工具集改写。按需安装，装完就是普通 SKILL.md，可随时编辑、停用或撤销。</p>
            </div>
          </div>
          <div className="preset-bar">
            <div className="seg-ctl" role="tablist" aria-label="技能分类">
              {PRESET_CATS.map((c) => (
                <button key={c} role="tab" aria-selected={cat === c} className={cat === c ? 'on' : ''} onClick={() => setCat(c)}>{c}</button>
              ))}
            </div>
            <span className="spacer" />
            {pendingPresets.length > 0 ? (
              <button
                className="btn-outline"
                disabled={installing !== null}
                onClick={() => void installPresets(pendingPresets.map((p) => p.id), 'batch')}
              >
                {installing === 'batch' ? '安装中…' : `一键安装${cat === '全部' ? '全部' : `「${cat}」`}（${pendingPresets.length}）`}
              </button>
            ) : (
              <span className="muted small">当前分类已全部安装</span>
            )}
          </div>
          <div className="skill-grid">
            {visiblePresets.map((p) => (
              <div key={p.id} className={`skill-card preset-card ${p.installed ? 'installed' : ''}`}>
                <div className="skill-top">
                  <div className="skill-title">
                    <div className="preset-title-row">
                      <span className="skill-name">{p.name}</span>
                      <span className="preset-tag">{p.category}</span>
                    </div>
                    <div className="muted small">常驻约 {formatTokens(p.residentTokens)} token · 全文约 {formatTokens(p.bodyTokens)} token</div>
                  </div>
                </div>
                <p className="skill-desc">{p.description}</p>
                <div className="skill-foot">
                  <button className="link small" onClick={() => setPreview(p)}>预览内容</button>
                  <span className="preset-upstream" title={`来源：${p.source}`}>ECC/{p.upstream}</span>
                  <span className="spacer" />
                  {p.installed ? (
                    <>
                      <span className="preset-done">已安装</span>
                      {p.installedId && <button className="link small" onClick={() => void editById(p.installedId!)}>编辑</button>}
                    </>
                  ) : (
                    <button
                      className="btn-outline preset-install"
                      disabled={installing !== null}
                      onClick={() => void installPresets([p.id], p.id)}
                    >
                      {installing === p.id ? '安装中…' : '＋ 安装'}
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {preview && (
        <PresetPreview
          preset={preview}
          installing={installing === preview.id}
          onClose={() => setPreview(null)}
          onEdit={(id) => { setPreview(null); void editById(id); }}
          onInstall={async () => {
            await installPresets([preview.id], preview.id);
            setPreview(null);
          }}
        />
      )}

      {editing && (
        <SkillEditor
          value={editing}
          onClose={() => setEditing(null)}
          onSave={async (v) => {
            if (v.id) await api.updateSkill(v.id, { name: v.name, description: v.description, body: v.body });
            else {
              const [s] = await api.createSkill({ name: v.name, description: v.description, body: v.body });
              setFlash(s.id);
            }
            setEditing(null);
            await reload();
          }}
        />
      )}
    </>
  );
}

function PresetPreview({ preset, installing, onClose, onInstall, onEdit }: {
  preset: SkillPresetView;
  installing: boolean;
  onClose: () => void;
  onInstall: () => Promise<void>;
  onEdit: (id: string) => void;
}) {
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog preset-dialog" role="dialog" aria-modal="true" aria-labelledby="preset-preview-title">
        <div className="preset-dialog-head">
          <div className="preset-title-row">
            <div className="dialog-title" id="preset-preview-title">{preset.name}</div>
            <span className="preset-tag">{preset.category}</span>
          </div>
          <div className="muted small">来源：{preset.source} · skills/{preset.upstream}</div>
          <div className="preset-trigger"><strong>什么时候用：</strong>{preset.description}</div>
        </div>
        <div className="preset-preview-body answer">
          <Markdown remarkPlugins={[remarkGfm]}>{preset.body}</Markdown>
        </div>
        <div className="dialog-foot">
          <span className="muted small">常驻约 {formatTokens(preset.residentTokens)} token · 调用时读全文约 {formatTokens(preset.bodyTokens)} token</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={onClose}>关闭</button>
            {preset.installed ? (
              preset.installedId && <button className="btn-primary" onClick={() => onEdit(preset.installedId!)}>去编辑</button>
            ) : (
              <button className="btn-primary" disabled={installing} onClick={() => void onInstall()}>
                {installing ? '安装中…' : '安装到我的技能'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function SkillEditor({ value, onClose, onSave }: {
  value: { id: string | null; name: string; description: string; body: string };
  onClose: () => void;
  onSave: (v: { id: string | null; name: string; description: string; body: string }) => Promise<void>;
}) {
  const [v, setV] = useState(value);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const ok = v.name.trim() && v.description.trim() && v.body.trim();
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog skill-editor" role="dialog" aria-modal="true">
        <div className="dialog-title">{value.id ? '编辑技能' : '新建技能'}</div>
        <label className="field">
          <span>名字</span>
          <input value={v.name} placeholder="比如：写周报" autoFocus onChange={(e) => setV({ ...v, name: e.target.value })} />
        </label>
        <label className="field">
          <span>什么时候用</span>
          <input value={v.description} placeholder="比如：用户让我写周报、总结这周工作时使用" onChange={(e) => setV({ ...v, description: e.target.value })} />
          <em>Kaze 平时只看得到这一句，靠它判断要不要用这个技能，写具体一点。</em>
        </label>
        <label className="field grow">
          <span>怎么做</span>
          <textarea value={v.body} placeholder={'一步一步写清楚，比如：\n1. 先找这周的笔记\n2. 按固定的四段格式整理\n3. 写完问用户要不要保存'} onChange={(e) => setV({ ...v, body: e.target.value })} />
        </label>
        {error && <p className="error">{error}</p>}
        <div className="dialog-foot">
          <span className="muted small">保存为 SKILL.md，和 Claude 的技能格式通用</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={onClose}>取消</button>
            <button
              className="btn-primary"
              disabled={!ok || saving}
              onClick={async () => {
                setSaving(true);
                setError(null);
                try {
                  await onSave(v);
                } catch (e) {
                  setError((e as Error).message);
                  setSaving(false);
                }
              }}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------- MCP ----------------

const STATE: Record<McpStatus['state'], string> = { off: '已停用', connecting: '连接中…', connected: '已连接', error: '连接失败' };

function McpPanel({ onCount }: { onCount: (n: number) => void }) {
  const [list, setList] = useState<McpStatus[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState<McpStatus | 'new' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const l = await api.mcp();
      setList(l);
      onCount(l.length);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [onCount]);
  useEffect(() => { void reload(); }, [reload]);
  // 有服务正在连接时轮询状态
  const pending = list?.some((s) => s.state === 'connecting');
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => void reload(), 1200);
    return () => clearInterval(t);
  }, [pending, reload]);

  const run = async (f: () => Promise<unknown>) => {
    setError(null);
    try {
      await f();
    } catch (e) {
      setError((e as Error).message);
    }
    await reload();
  };

  if (!list) return error ? <p className="error">{error}</p> : null;
  const tokens = list.reduce((n, s) => n + (s.state === 'connected' ? s.tokens : 0), 0);
  const connected = list.filter((s) => s.state === 'connected').length;

  return (
    <>
      <div className="ext-bar">
        <div className="ext-stat">
          <strong>{connected}</strong> / {list.length} 个已连接
          <span className="dot-sep" />
          工具说明常驻约 <strong>{formatTokens(tokens)}</strong> token
          <span className="muted small">　用不上的工具可以单独关掉，省 token</span>
        </div>
        <span className="spacer" />
        <button className="btn-primary" onClick={() => setAdding('new')}>＋ 添加 MCP 服务</button>
      </div>
      {error && <p className="error">{error}</p>}

      {!list.length ? (
        <div className="ext-empty">
          <div className="ext-empty-icon">
            <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M9 7V3.5M15 7V3.5M7 7h10v4a5 5 0 0 1-10 0Z" /><path d="M12 16v4.5" /></svg>
          </div>
          <h3>还没有连接 MCP 服务</h3>
          <p className="muted">MCP 是一种通用插头：接上之后，Kaze 就能用别的软件和服务的功能，比如读写日历、操作 GitHub、查数据库。<br />很多服务的说明文档里都有一段 JSON 配置，复制过来粘贴就能添加。</p>
          <div className="actions" style={{ justifyContent: 'center' }}>
            <button className="btn-outline" onClick={() => setAdding('new')}>添加第一个服务</button>
          </div>
        </div>
      ) : (
        <div className="mcp-list">
          {list.map((s, i) => {
            const expanded = open === s.id;
            const on = s.tools.filter((t) => t.enabled).length;
            return (
              <div key={s.id} className={`mcp-card ${s.state} ${expanded ? 'expanded' : ''}`} style={{ animationDelay: `${i * 35}ms` }}>
                <div className="mcp-row" onClick={() => setOpen(expanded ? null : s.id)}>
                  <span className={`state-dot ${s.state}`} />
                  <div className="mcp-main">
                    <div className="mcp-name">{s.name}<span className={`mcp-state ${s.state}`}>{STATE[s.state]}</span></div>
                    <div className="mcp-cmd">{s.transport === 'stdio' ? [s.command, ...(s.args ?? [])].join(' ') : s.url}</div>
                  </div>
                  {s.state === 'connected' && (
                    <div className="mcp-meta">
                      <span><strong>{on}</strong>/{s.tools.length} 个工具</span>
                      <span className="muted">约 {formatTokens(s.tokens)} token</span>
                    </div>
                  )}
                  <Toggle on={s.enabled} label={s.enabled ? '停用' : '启用'} onChange={(v) => void run(() => api.updateMcp(s.id, { enabled: v }))} />
                  <svg className="chev" width="12" height="12" viewBox="0 0 12 12"><path d="M4 2.5 7.5 6 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </div>
                {s.state === 'error' && s.error && <div className="ext-warn mcp-error">{s.error}</div>}
                {expanded && (
                  <div className="mcp-detail">
                    <div className="mcp-opts">
                      <label className="opt">
                        <Toggle on={s.confirm} label="调用前先问我" onChange={(v) => void run(() => api.updateMcp(s.id, { confirm: v }))} />
                        <span>每次调用前先问我<em>关掉后 Kaze 会直接使用这个服务的工具</em></span>
                      </label>
                      <span className="spacer" />
                      <button className="btn-outline" onClick={() => void run(() => api.restartMcp(s.id))}>重新连接</button>
                      <button className="btn-outline" onClick={() => setAdding(s)}>编辑</button>
                      <button className="btn-outline danger" onClick={() => { if (confirm(`移除「${s.name}」？`)) void run(() => api.deleteMcp(s.id)); }}>移除</button>
                    </div>
                    {!!s.tools.length && (
                      <div className="tool-list">
                        {s.tools.map((t) => (
                          <div key={t.name} className={`tool-item ${t.enabled ? '' : 'off'}`}>
                            <div className="tool-text">
                              <code>{t.name}</code>
                              <span className="muted small">{t.description.split('\n')[0] || '（没有说明）'}</span>
                            </div>
                            <span className="muted small nowrap">{t.tokens} token</span>
                            <Toggle
                              on={t.enabled}
                              label={t.enabled ? '关掉这个工具' : '打开这个工具'}
                              onChange={(v) => {
                                const off = new Set(s.disabledTools ?? []);
                                if (v) off.delete(t.name);
                                else off.add(t.name);
                                void run(() => api.updateMcp(s.id, { disabledTools: [...off] }));
                              }}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                    {s.state === 'connected' && !s.tools.length && <p className="muted small">这个服务没有提供工具。</p>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <p className="muted small ext-note">MCP 服务能读写你的文件或代表你操作账号，只添加你信任的来源。填进来的 Key 保存在这台电脑的 Kaze 数据目录里。</p>

      {adding && (
        <McpDialog
          initial={adding === 'new' ? null : adding}
          onClose={() => setAdding(null)}
          onDone={async (id) => { setAdding(null); if (id) setOpen(id); await reload(); }}
        />
      )}
    </>
  );
}

const JSON_EXAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "${isMac ? '/Users/你/Documents' : 'C:\\\\Users\\\\你\\\\Documents'}"]
    }
  }
}`;

/** "KEY=VALUE" 一行一个 ↔ 对象 */
const toLines = (o?: Record<string, string>) => Object.entries(o ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
const fromLines = (s: string, sep = '=') =>
  Object.fromEntries(s.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf(sep);
    return i < 0 ? [l, ''] : [l.slice(0, i).trim(), l.slice(i + 1).trim()];
  }));
/** 命令行参数：按空格切开，引号里的空格保留 */
const splitArgs = (s: string) => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((a) => a.replace(/^(["'])(.*)\1$/, '$2'));
const joinArgs = (a?: string[]) => (a ?? []).map((x) => (/\s/.test(x) ? `"${x}"` : x)).join(' ');

function McpDialog({ initial, onClose, onDone }: { initial: McpStatus | null; onClose: () => void; onDone: (id: string | null) => Promise<void> }) {
  const [mode, setMode] = useState<'json' | 'form'>(initial ? 'form' : 'json');
  const [jsonText, setJsonText] = useState('');
  const [f, setF] = useState({
    name: initial?.name ?? '',
    transport: initial?.transport ?? ('stdio' as McpServerConfig['transport']),
    command: initial?.command ?? '',
    args: joinArgs(initial?.args),
    env: toLines(initial?.env),
    url: initial?.url ?? '',
    headers: Object.entries(initial?.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join('\n'),
  });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      if (mode === 'json') {
        const added = await api.addMcp({ json: jsonText });
        await onDone(added[0]?.id ?? null);
        return;
      }
      const cfg: Partial<McpServerConfig> = f.transport === 'stdio'
        ? { name: f.name, transport: 'stdio', command: f.command.trim(), args: splitArgs(f.args), env: fromLines(f.env) }
        : { name: f.name, transport: 'http', url: f.url.trim(), headers: fromLines(f.headers, ':') };
      if (initial) {
        await api.updateMcp(initial.id, cfg);
        await onDone(initial.id);
      } else {
        const [s] = await api.addMcp(cfg);
        await onDone(s.id);
      }
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };
  const ok = mode === 'json' ? jsonText.trim() : f.transport === 'stdio' ? f.command.trim() : f.url.trim();

  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog mcp-dialog" role="dialog" aria-modal="true">
        <div className="dialog-title">{initial ? `编辑「${initial.name}」` : '添加 MCP 服务'}</div>
        {!initial && (
          <div className="seg-ctl">
            <button className={mode === 'json' ? 'on' : ''} onClick={() => setMode('json')}>粘贴配置</button>
            <button className={mode === 'form' ? 'on' : ''} onClick={() => setMode('form')}>手动填写</button>
          </div>
        )}
        {mode === 'json' ? (
          <label className="field grow">
            <span>把服务说明文档里的 JSON 配置整段粘贴进来</span>
            <textarea className="mono" value={jsonText} placeholder={JSON_EXAMPLE} autoFocus spellCheck={false} onChange={(e) => setJsonText(e.target.value)} />
            <em>支持 Claude Desktop、Cursor 等常见格式，一次可以添加多个。</em>
          </label>
        ) : (
          <>
            <label className="field">
              <span>名字</span>
              <input value={f.name} placeholder="比如：GitHub" onChange={(e) => setF({ ...f, name: e.target.value })} />
            </label>
            <div className="field">
              <span>连接方式</span>
              <div className="seg-ctl">
                <button className={f.transport === 'stdio' ? 'on' : ''} onClick={() => setF({ ...f, transport: 'stdio' })}>本地命令</button>
                <button className={f.transport === 'http' ? 'on' : ''} onClick={() => setF({ ...f, transport: 'http' })}>远程地址</button>
              </div>
            </div>
            {f.transport === 'stdio' ? (
              <>
                <label className="field">
                  <span>命令</span>
                  <input className="mono" value={f.command} placeholder="npx" spellCheck={false} onChange={(e) => setF({ ...f, command: e.target.value })} />
                </label>
                <label className="field">
                  <span>参数</span>
                  <input className="mono" value={f.args} placeholder="-y @modelcontextprotocol/server-filesystem ~/Documents" spellCheck={false} onChange={(e) => setF({ ...f, args: e.target.value })} />
                </label>
                <label className="field">
                  <span>环境变量<em>一行一个，KEY=VALUE，比如需要的 API Key</em></span>
                  <textarea className="mono short" value={f.env} placeholder="GITHUB_TOKEN=ghp_..." spellCheck={false} onChange={(e) => setF({ ...f, env: e.target.value })} />
                </label>
              </>
            ) : (
              <>
                <label className="field">
                  <span>服务地址</span>
                  <input className="mono" value={f.url} placeholder="https://example.com/mcp" spellCheck={false} onChange={(e) => setF({ ...f, url: e.target.value })} />
                </label>
                <label className="field">
                  <span>请求头<em>一行一个，比如 Authorization: Bearer xxx</em></span>
                  <textarea className="mono short" value={f.headers} spellCheck={false} onChange={(e) => setF({ ...f, headers: e.target.value })} />
                </label>
              </>
            )}
          </>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-foot">
          <span className="muted small">保存后会立刻尝试连接</span>
          <div className="dialog-actions">
            <button className="btn-outline" onClick={onClose}>取消</button>
            <button className="btn-primary" disabled={!ok || saving} onClick={() => void save()}>{saving ? '保存中…' : initial ? '保存' : '添加'}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

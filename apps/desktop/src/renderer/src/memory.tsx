import { useCallback, useEffect, useState } from 'react';
import { isMac } from './platform.ts';
import { api, formatTokens, type Agent, type MemoryOverview, type MemoryTarget, type ProjectMemory, type ProjectMemoryDetail } from './api.ts';
import { folderName } from './workspace.tsx';
import { changeLabel, dayLabel, time } from './pages.tsx';

type Tab = 'about' | 'memory' | 'recent' | 'persona' | 'project';
const TABS: Record<Tab, string> = { about: '关于我', memory: '记忆', recent: '近况', persona: '人格', project: '项目' };
const NOTES: Record<MemoryTarget, string> = { about: '所有 Agent 共享', memory: '工作约定、环境信息', persona: '名字和说话方式' };
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

/**
 * agent：看哪个 Agent 的记忆（人格、记忆、近况是它自己的，「关于我」和项目记忆大家共享）；
 * project：从对话标题栏点进来时直接打开这个文件夹的项目记忆
 */
export function Memory({ agent, project, onOpenJournal, onGoSettings }: { agent?: Agent; project?: string | null; onOpenJournal: () => void; onGoSettings: () => void }) {
  const agentId = agent?.id ?? 'kaze';
  const who = agent?.name ?? 'Kaze';
  const [data, setData] = useState<MemoryOverview | null>(null);
  const [tab, setTab] = useState<Tab>(project ? 'project' : 'about');
  useEffect(() => { if (project) setTab('project'); }, [project]);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      setData(await api.memory(agentId));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [agentId]);
  useEffect(() => {
    void reload();
  }, [reload]);

  if (!data) return <div className="page"><div className="drag page-drag" />{error && <p className="error">{error}</p>}</div>;
  if (!data.available) {
    return (
      <div className="page">
        <div className="drag page-drag" />
        <h1>记忆</h1>
        <p className="muted">Kaze 的记忆是笔记文件夹里的普通 Markdown 文件。先连接一个笔记文件夹，Kaze 才能开始记事。</p>
        <button className="btn-primary" onClick={onGoSettings}>去连接笔记文件夹</button>
      </div>
    );
  }

  const r = data.resident;
  const used = r.persona + r.about + r.memory + r.recent;
  const revert = async (id: number) => {
    setError(null);
    try {
      await api.revert(id);
      await reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="memory">
      <div className="memory-head">
        <div className="drag page-drag" />
        <div className="memory-title">
          <div>
            <h1>{agent && !agent.isDefault ? `${who} 的记忆` : '记忆'}</h1>
            <p className="muted">{who} 记住的一切都在这里，也都是你笔记文件夹里的普通文件：{home(data.dir)}/{agent && !agent.isDefault ? `。「关于我」所有 Agent 共享，人格、记忆和近况是 ${who} 自己的` : ''}</p>
          </div>
          <button className="btn-outline" onClick={() => void window.kaze.openFolder(data.dir)}>{isMac ? '在 Finder 中打开' : '在资源管理器中打开'}</button>
        </div>
        <div className="tabs">
          {(Object.keys(TABS) as Tab[]).map((t) => (
            <button key={t} className={`tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>{TABS[t]}</button>
          ))}
        </div>
      </div>
      <div className="memory-body">
        <div className="memory-main">
          {error && <p className="error">{error}</p>}
          {tab === 'recent' ? (
            <Recent data={data} />
          ) : tab === 'project' ? (
            <Projects initial={project ?? null} onChanged={reload} />
          ) : (
            <Editor
              key={tab}
              file={data.files[tab]}
              note={NOTES[tab]}
              save={async (text) => { await api.saveMemory(agentId, tab, text); await reload(); }}
            />
          )}
        </div>
        <aside className="memory-side">
          <div className="resident">
            <div className="muted small">可用记忆量估算</div>
            <div className="resident-num">{formatTokens(used)} / {formatTokens(r.budget)} token</div>
            <div className="seg">
              {(['persona', 'about', 'memory', 'recent'] as const).map((k, i) => (
                <span key={k} style={{ width: `${Math.min(100, (r[k] / r.budget) * 100)}%`, opacity: 1 - i * 0.2 }} />
              ))}
            </div>
            <div className="muted small">人格 {r.persona} · 关于我 {r.about} · 记忆 {r.memory} · 近况 {r.recent}</div>
            <div className="muted small">人格随对话加载，其他内容按本轮需求选取。</div>
          </div>
          <div className="side-title">最近改动</div>
          {!data.recentChanges.length && <p className="muted small">还没有改动。和 {who} 聊天时说「记住……」，或者等对话结束后的后台复盘。</p>}
          {data.recentChanges.map((e) => (
            <div key={e.id} className={`change ${e.revertedBy ? 'reverted' : ''}`}>
              <div className="change-meta">
                <span className="muted small">{dayLabel(e.createdAt)} {time(e.createdAt)} · {changeLabel(e)}</span>
                {!e.revertedBy && e.actor !== 'revert' && <button className="link small" onClick={() => void revert(e.id)}>撤销</button>}
              </div>
              <div>{e.summary}</div>
            </div>
          ))}
          <button className="link small" onClick={onOpenJournal}>查看全部改动记录 →</button>
        </aside>
      </div>
    </div>
  );
}

function Editor({ file, note, save, title }: {
  file: { path: string; content: string; limit: number };
  note: string;
  save: (text: string) => Promise<void>;
  /** 标题，不给就用文件名 */
  title?: string;
}) {
  const [text, setText] = useState(file.content);
  const [msg, setMsg] = useState<string | null>(null);
  const dirty = text !== file.content;
  const chars = Array.from(text.split('\n').filter((l) => l.trim() && !/^#{1,6}\s/.test(l)).join('')).length;
  const over = chars > file.limit;

  const onSave = async () => {
    setMsg(null);
    try {
      await save(text);
      setMsg('已保存，从下一次对话开始生效。');
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  return (
    <>
      <div className="file-head">
        <strong>{title ?? file.path.split('/').at(-1)}</strong>
        <span className="muted small">{note}</span>
        <span className="spacer" />
        <div className={`bar ${over ? 'over' : ''}`}><span style={{ width: `${Math.min(100, (chars / file.limit) * 100)}%` }} /></div>
        <span className={`small ${over ? 'error' : 'muted'}`}>{chars} / {file.limit} 字</span>
      </div>
      <textarea className="memory-text" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      <div className="file-foot">
        <span className="muted small">{msg ?? '可以直接编辑，保存后从下一次对话开始生效'}</span>
        <div className="actions">
          {dirty && <button className="btn-outline" onClick={() => setText(file.content)}>还原</button>}
          <button className="btn-primary" disabled={!dirty || over} onClick={() => void onSave()}>保存</button>
        </div>
      </div>
    </>
  );
}

/**
 * 项目记忆：一个项目文件夹一篇，只在绑定了这个文件夹的对话里读进去，所有 Agent 共用。
 * 左边一列是有记忆的项目（从对话点进来的文件夹还没有记忆也列上），右边编辑选中的那篇。
 */
function Projects({ initial, onChanged }: { initial: string | null; onChanged: () => Promise<void> }) {
  const [list, setList] = useState<ProjectMemory[] | null>(null);
  const [root, setRoot] = useState<string | null>(initial);
  const [detail, setDetail] = useState<ProjectMemoryDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    const l = await api.projectMemories();
    setList(l);
    setRoot((r) => r ?? l[0]?.root ?? null);
  }, []);
  useEffect(() => { void loadList().catch((e: Error) => setError(e.message)); }, [loadList]);
  useEffect(() => { if (initial) setRoot(initial); }, [initial]);
  const loadDetail = useCallback(async () => {
    if (!root) return setDetail(null);
    setDetail(await api.projectMemory(root));
  }, [root]);
  useEffect(() => { void loadDetail().catch((e: Error) => setError(e.message)); }, [loadDetail]);

  if (!list) return error ? <p className="error">{error}</p> : null;
  // 从对话点进来、还没记过东西的文件夹，也放进列表里
  const items: ProjectMemory[] = root && !list.some((p) => p.root === root) && detail && detail.root === root ? [detail, ...list] : list;
  if (!items.length) {
    return (
      <div className="project-empty">
        <p>还没有项目记忆。</p>
        <p className="muted">在「新对话」旁边点文件夹图标、选一个项目文件夹开始干活，Kaze 会把这个项目的约定、定下的方案、踩过的坑和进展记在这里。只有在这个文件夹里的对话才会读到，离开就不带；所有 Agent 共用同一份。</p>
      </div>
    );
  }

  const after = async () => { await Promise.all([loadList(), loadDetail(), onChanged()]); };
  const relink = async (p: ProjectMemoryDetail) => {
    setError(null);
    const next = await window.kaze.pickFolder(`「${folderName(p.root)}」现在在哪个文件夹？`);
    if (!next) return;
    try {
      await api.relinkProjectMemory(p.path, next);
      setRoot(next);
      await after();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="projects">
      <div className="project-list" role="listbox" aria-label="项目">
        {items.map((p) => (
          <button key={p.root} role="option" aria-selected={p.root === root} className={`project-row ${p.root === root ? 'on' : ''}`} title={p.root} onClick={() => setRoot(p.root)}>
            <span className="project-row-name">{folderName(p.root)}</span>
            <span className="muted small">{p.missing ? <span className="error">文件夹不见了</span> : p.items ? `${p.items} 条` : '还是空的'}</span>
          </button>
        ))}
      </div>
      <div className="project-detail">
        {error && <p className="error">{error}</p>}
        {detail && (
          <>
            <div className="project-where">
              <span className="muted small" title={detail.root}>{home(detail.root)}</span>
              <span className="spacer" />
              {!detail.missing && <button className="link small" onClick={() => void window.kaze.openFolder(detail.root)}>打开文件夹</button>}
              {detail.exists && <button className="link small" onClick={() => void relink(detail)}>{detail.missing ? '找到它现在的位置…' : '换成别的文件夹…'}</button>}
            </div>
            {detail.missing && <p className="project-missing small">这个文件夹挪走、改名或删掉了，在新位置开的对话读不到这份记忆。点「找到它现在的位置」重新关联。</p>}
            <Editor
              key={detail.path + detail.root}
              file={{ path: detail.path, content: detail.body, limit: detail.limit }}
              title={detail.path.split('/').at(-1)}
              note="只在这个文件夹的对话里读进去 · 所有 Agent 共用"
              save={async (text) => { await api.saveProjectMemory(detail.root, text); await after(); }}
            />
          </>
        )}
      </div>
    </div>
  );
}

function Recent({ data }: { data: Extract<MemoryOverview, { available: true }> }) {
  const { today, days, todayPath, todayChars, todayLimit } = data.recent;
  const root = data.dir.replace(/\/Kaze$/, '');
  return (
    <>
      <div className="file-head">
        <strong>今天（{today.day}）</strong>
        <span className="muted small">{todayPath}</span>
        <span className="spacer" />
        <span className="muted small">{todayChars} / {todayLimit} 字</span>
      </div>
      <div className="recent-box">
        {today.items.length ? <ul>{today.items.map((i, k) => <li key={k}>{i}</li>)}</ul> : <p className="muted">今天还没有记录。对话结束后，后台复盘会把今天做的事记到这里。</p>}
        {!!today.items.length && <button className="link small" onClick={() => void window.kaze.openNote(`${root}/${todayPath}`)}>打开今天的日记</button>}
      </div>
      <div className="file-head"><strong>前 6 天</strong><span className="muted small">每天压成一句，提及近况时按需读取。更早的每周并入「关于我」的长期情况</span></div>
      <div className="recent-box">
        {days.map((d) => (
          <div key={d.day} className="day-row">
            <span className="muted">{d.day.slice(5)}</span>
            <span>{d.summary ?? (d.items.length ? `${d.items.join('；')}（还没压缩）` : <span className="muted">—</span>)}</span>
          </div>
        ))}
      </div>
    </>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { isMac } from './platform.ts';
import { api, formatTokens, type Agent, type MemoryOverview, type MemoryTarget } from './api.ts';
import { changeLabel, dayLabel, time } from './pages.tsx';

type Tab = 'about' | 'memory' | 'recent' | 'persona';
const TABS: Record<Tab, string> = { about: '关于我', memory: '记忆', recent: '近况', persona: '人格' };
const NOTES: Record<MemoryTarget, string> = { about: '所有 Agent 共享', memory: '工作约定、环境信息', persona: '名字和说话方式' };
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

/** agent：看哪个 Agent 的记忆（人格、记忆、近况是它自己的，「关于我」大家共享） */
export function Memory({ agent, onOpenJournal, onGoSettings }: { agent?: Agent; onOpenJournal: () => void; onGoSettings: () => void }) {
  const agentId = agent?.id ?? 'kaze';
  const who = agent?.name ?? 'Kaze';
  const [data, setData] = useState<MemoryOverview | null>(null);
  const [tab, setTab] = useState<Tab>('about');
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
          ) : (
            <Editor key={tab} agentId={agentId} target={tab} file={data.files[tab]} onSaved={reload} />
          )}
        </div>
        <aside className="memory-side">
          <div className="resident">
            <div className="muted small">每次对话常驻的记忆</div>
            <div className="resident-num">{formatTokens(used)} / {formatTokens(r.budget)} token</div>
            <div className="seg">
              {(['persona', 'about', 'memory', 'recent'] as const).map((k, i) => (
                <span key={k} style={{ width: `${Math.min(100, (r[k] / r.budget) * 100)}%`, opacity: 1 - i * 0.2 }} />
              ))}
            </div>
            <div className="muted small">人格 {r.persona} · 关于我 {r.about} · 记忆 {r.memory} · 近况 {r.recent}</div>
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

function Editor({ agentId, target, file, onSaved }: { agentId: string; target: MemoryTarget; file: { path: string; content: string; chars: number; limit: number }; onSaved: () => Promise<void> }) {
  const [text, setText] = useState(file.content);
  const [msg, setMsg] = useState<string | null>(null);
  const dirty = text !== file.content;
  const chars = Array.from(text.split('\n').filter((l) => l.trim() && !/^#{1,6}\s/.test(l)).join('')).length;
  const over = chars > file.limit;

  const save = async () => {
    setMsg(null);
    try {
      await api.saveMemory(agentId, target, text);
      await onSaved();
      setMsg('已保存，从下一次对话开始生效。');
    } catch (e) {
      setMsg((e as Error).message);
    }
  };

  return (
    <>
      <div className="file-head">
        <strong>{file.path.split('/').at(-1)}</strong>
        <span className="muted small">{NOTES[target]}</span>
        <span className="spacer" />
        <div className={`bar ${over ? 'over' : ''}`}><span style={{ width: `${Math.min(100, (chars / file.limit) * 100)}%` }} /></div>
        <span className={`small ${over ? 'error' : 'muted'}`}>{chars} / {file.limit} 字</span>
      </div>
      <textarea className="memory-text" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
      <div className="file-foot">
        <span className="muted small">{msg ?? '可以直接编辑，保存后从下一次对话开始生效'}</span>
        <div className="actions">
          {dirty && <button className="btn-outline" onClick={() => setText(file.content)}>还原</button>}
          <button className="btn-primary" disabled={!dirty || over} onClick={() => void save()}>保存</button>
        </div>
      </div>
    </>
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
      <div className="file-head"><strong>前 6 天</strong><span className="muted small">每天压成一句，常驻在对话里；更早的每周并入「关于我」的长期情况</span></div>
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

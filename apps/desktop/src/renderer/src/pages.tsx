import { useCallback, useEffect, useState } from 'react';
import { api, formatCost, formatTokens, resetConnection, type UsageRow, type BalanceRow, type Config, type JournalDetail, type JournalEntry, type ModelInfo, type NotesInfo, type SandboxInfo, type Thinking } from './api.ts';
import { clampTo, levelsOf, levelsSummary } from './picker.tsx';
import { ProviderSetup } from './providers.tsx';
import { APPROVAL } from './workspace.tsx';
import { AboutUpdate } from './update.tsx';
import { Appearance, setUi, useUi } from './theme.tsx';
import { Toggle } from './extensions.tsx';
import { BrowserSettings } from './rich.tsx';
import { ComputerSettings } from './computer.tsx';
import { BehaviorPanel } from './behavior.tsx';
import { DiffViewer } from './diff.tsx';

const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

// ---------- diff ----------

export function Diff({ text }: { text: string }) {
  return <DiffViewer text={text} compact showFileHeaders={false} />;
}

// ---------- 设置 ----------

export function Settings({ notes, onNotesChanged, onSettingsChanged, onKeySaved, onOpenUpdate, onOpenDshImport }: {
  notes: NotesInfo | null;
  onOpenUpdate: () => void;
  onOpenDshImport?: () => void;
  onNotesChanged: () => Promise<void>;
  onSettingsChanged: () => Promise<void>;
  onKeySaved: () => Promise<void>;
}) {
  const [config, setConfig] = useState<Config | null>(null);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [sandbox, setSandbox] = useState<(SandboxInfo & { enabled: boolean }) | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [rate, setRate] = useState('');
  const { chatNotifications } = useUi();
  const [notifyError, setNotifyError] = useState('');

  const reloadConfigAndModels = useCallback(async () => {
    const [c, m] = await Promise.all([api.settings(), api.models().catch(() => ({ models: [] as ModelInfo[] }))]);
    setConfig(c);
    setRate(String(c.currency.usdToCny));
    setModels(m.models.filter((x) => x.available));
  }, []);

  useEffect(() => {
    void reloadConfigAndModels();
    void api.sandboxStatus().then(setSandbox).catch(() => {});
  }, [reloadConfigAndModels]);

  const saveDefaultModel = async (slot: 'kaze-main' | 'kaze-small', ref: string) => {
    if (!config) return;
    const slash = ref.indexOf('/');
    if (slash < 0) return;
    const provider = ref.slice(0, slash);
    const model = ref.slice(slash + 1);
    const next = await api.updateSettings({ models: { ...config.models, [slot]: { provider, model } } });
    setConfig(next);
    await onSettingsChanged();
  };

  const saveDefaultThinking = async (thinking: Thinking) => {
    if (!config) return;
    const next = await api.updateSettings({ thinking });
    setConfig(next);
    await onSettingsChanged();
  };

  const mainModelRef = config ? `${config.models['kaze-main'].provider}/${config.models['kaze-main'].model}` : '';
  const mainModelInfo = models.find((m) => m.ref === mainModelRef);
  const mainLevels = levelsOf(mainModelInfo);
  const effectiveThinking = config ? clampTo(mainLevels, config.thinking) : 'off';

  const groupedModels = [...models.reduce((map, m) => {
    const list = map.get(m.provider) ?? { name: m.providerName, items: [] as ModelInfo[] };
    list.items.push(m);
    map.set(m.provider, list);
    return map;
  }, new Map<string, { name: string; items: ModelInfo[] }>()).values()];

  const connect = async (path: string | null, create = false) => {
    if (!path) return;
    setMsg('正在连接并建立索引…');
    try {
      const s = await api.setNotes(path, create);
      await onNotesChanged();
      setMsg(`已连接 ${home(s.path ?? path)}，索引了 ${s.notes} 篇笔记。`);
    } catch (e) {
      setMsg(`连接失败：${(e as Error).message}`);
    }
  };

  const saveCurrency = async (patch: Partial<Config['currency']>) => {
    if (!config) return;
    const next = await api.updateSettings({ currency: { ...config.currency, ...patch } });
    setConfig(next);
    await onSettingsChanged();
  };

  return (
    <div className="page settings-page">
      <div className="drag page-drag" />
      <h1>设置</h1>
      {msg && <p className="muted settings-msg">{msg}</p>}

      <h2>外观</h2>
      <Appearance />

      <h2>系统通知</h2>
      <section className="box">
        <div className="row">
          <div>
            后台对话提醒
            <div className="muted small">离开当前对话后，有新回复、出错或需要你确认时通知你。通知不显示对话内容。</div>
          </div>
          <Toggle label="后台对话提醒" on={chatNotifications} onChange={(on) => {
            setNotifyError('');
            void setUi({ chatNotifications: on }).catch(() => setNotifyError('未能保存通知设置，请重试。'));
          }} />
        </div>
        {notifyError && <p className="error" role="alert">{notifyError}</p>}
      </section>

      <h2>笔记文件夹</h2>
      <p className="muted small">Kaze 记住的事都写成普通的 Markdown 文件放在这里。Kaze 只在里面的 Kaze/ 目录自由写入，改你自己的笔记前会先问你。</p>
      <section className="box">
        <div className="row">
          <div>
            <div>{notes?.path ? home(notes.path) : '还没有连接'}</div>
            <div className="muted small">{notes?.path ? `已索引 ${notes.notes} 篇笔记` : notes?.error ?? '新建一个，或者选你已有的笔记库（比如 Obsidian）'}</div>
          </div>
          <div className="choices">
            {!notes?.path && notes?.suggested && (
              <button className="btn-primary" onClick={() => void connect(notes.suggested, true)}>新建 {home(notes.suggested)}</button>
            )}
            <button className="btn-outline" onClick={() => void window.kaze.pickFolder('选择笔记文件夹').then((p) => connect(p, false))}>
              {notes?.path ? '换一个文件夹…' : '选择已有文件夹…'}
            </button>
          </div>
        </div>
        {!!notes?.obsidian.filter((p) => p !== notes.path).length && (
          <div className="row">
            <div className="muted small">检测到 Obsidian 库</div>
            <div className="choices">
              {notes.obsidian.filter((p) => p !== notes.path).map((p) => (
                <button key={p} className="btn-outline" onClick={() => void connect(p)}>{home(p)}</button>
              ))}
            </div>
          </div>
        )}
      </section>

      <h2>模型服务</h2>
      <p className="muted small">
        可以同时连几家，在输入框左下角随时切换。默认服务商：新对话用它的主模型（现在是 {config?.models['kaze-main'].model}），
        后台整理记忆、起标题用它便宜的小模型（现在是 {config?.models['kaze-small'].model}）。
      </p>
      <section className="box prov-box">
        <ProviderSetup
          mode="settings"
          onChanged={() => { void reloadConfigAndModels(); void onSettingsChanged(); }}
          onReady={() => { void reloadConfigAndModels(); void onKeySaved(); void onSettingsChanged(); }}
        />
      </section>
      {config && models.length > 0 && (
        <section className="box" style={{ marginTop: 10 }}>
          <div className="row">
            <div>
              <div>默认对话模型（主模型）</div>
              <div className="muted small">新对话默认使用该模型；每个对话也可以在输入框左下角单独切换</div>
            </div>
            <select
              value={mainModelRef}
              onChange={(e) => void saveDefaultModel('kaze-main', e.target.value)}
            >
              {!models.some((m) => m.ref === mainModelRef) && (
                <option value={mainModelRef}>
                  {config.models['kaze-main'].model}
                </option>
              )}
              {groupedModels.map((g) => (
                <optgroup key={g.name} label={g.name}>
                  {g.items.map((m) => <option key={m.ref} value={m.ref}>{m.name}</option>)}
                </optgroup>
              ))}
            </select>
          </div>
          <div className="row">
            <div>
              <div>默认思考强度</div>
              <div className="muted small">随主模型支持的档位自动同步（当前主模型：{levelsSummary(mainLevels)}）</div>
            </div>
            <select
              value={effectiveThinking}
              disabled={mainLevels.length <= 1}
              onChange={(e) => void saveDefaultThinking(e.target.value as Thinking)}
            >
              {mainLevels.map((l) => (
                <option key={l.value} value={l.value}>
                  {mainLevels.length === 1 && l.value !== 'off' ? `固定 · ${l.label}` : l.label}
                </option>
              ))}
            </select>
          </div>
          <div className="row">
            <div>
              <div>后台小模型</div>
              <div className="muted small">用于后台整理记忆、给对话起标题和命令安全审查（建议选速度快、便宜的模型）</div>
            </div>
            <select
              value={`${config.models['kaze-small'].provider}/${config.models['kaze-small'].model}`}
              onChange={(e) => void saveDefaultModel('kaze-small', e.target.value)}
            >
              {!models.some((m) => m.ref === `${config.models['kaze-small'].provider}/${config.models['kaze-small'].model}`) && (
                <option value={`${config.models['kaze-small'].provider}/${config.models['kaze-small'].model}`}>
                  {config.models['kaze-small'].model}
                </option>
              )}
              {groupedModels.map((g) => (
                <optgroup key={g.name} label={g.name}>
                  {g.items.map((m) => <option key={m.ref} value={m.ref}>{m.name}</option>)}
                </optgroup>
              ))}
            </select>
          </div>
        </section>
      )}

      <h2>审批方式</h2>
      <p className="muted small">
        新对话默认用哪一档：Kaze 改文件、执行命令、改你的笔记、用外部工具时，哪些要先问你。每个对话也能在输入框下面单独改。
      </p>
      <section className="box">
        {config && (['ask', 'auto', 'full'] as const).map((m) => (
          <label key={m} className="row radio-row">
            <div>
              {APPROVAL[m].label}{m === 'auto' && <span className="ap-tag" style={{ marginLeft: 6 }}>推荐</span>}
              <div className="muted small">{APPROVAL[m].hint}</div>
            </div>
            <input
              type="radio"
              name="approval"
              checked={config.approval === m}
              onChange={() => void api.updateSettings({ approval: m }).then(setConfig)}
            />
          </label>
        ))}
        {config && sandbox && (
          <label className="row radio-row">
            <div>
              OS 级命令沙箱
              <span className={`cmd-sb ${sandbox.available ? '' : 'off'}`} style={{ marginLeft: 8 }}>{sandbox.label}</span>
              <div className="muted small">
                {sandbox.available
                  ? `${sandbox.detail}；开启后，「替我审批」模式下沙箱内的常规测试/构建命令可免小模型审批直接放行。`
                  : sandbox.detail}
              </div>
            </div>
            <input
              type="checkbox"
              disabled={!sandbox.available}
              checked={sandbox.available && config.sandbox.enabled}
              onChange={(e) => {
                const enabled = e.target.checked;
                void api.updateSettings({ sandbox: { enabled } }).then((c) => {
                  setConfig(c);
                  setSandbox((s) => (s ? { ...s, enabled } : s));
                });
              }}
            />
          </label>
        )}
      </section>

      <h2>网页搜索</h2>
      <p className="muted small">
        填了 Key 之后 Kaze 才能联网搜索。目前支持 Tavily，每月有 1000 次免费额度，在 tavily.com 注册即可获得 Key。
      </p>
      <section className="box">
        <KeyRow provider="tavily" label="Tavily API Key" placeholder="tvly-…" valid={(k) => k.length > 8} onSaved={onKeySaved} setMsg={setMsg} />
      </section>

      {config && <BrowserSettings config={config} onUpdated={setConfig} />}
      {config && <ComputerSettings config={config} onUpdated={setConfig} />}

      {onOpenDshImport && (
        <>
          <h2>导入历史会话</h2>
          <p className="muted small">
            把 DeepSeek Harness（DSH）里的历史会话一键迁移到 Kaze，自动去重、保留原项目文件夹关联并支持全局搜索和直接续聊。
          </p>
          <section className="box">
            <div className="row">
              <div>
                <div>导入 DSH 会话</div>
                <div className="muted small">自动扫描 <code>~/.dsh/sessions</code>（或 <code>$DSH_HOME</code>），兼容 `.jsonl` 与 `.jsonl.zstd` 格式</div>
              </div>
              <button className="btn-outline" onClick={onOpenDshImport}>扫描并导入…</button>
            </div>
          </section>
        </>
      )}

      <h2>关于与更新</h2>
      <AboutUpdate onOpen={onOpenUpdate} />

      <h2>费用显示</h2>
      <section className="box">
        {config && (
          <>
            <div className="row">
              <div>币种</div>
              <select value={config.currency.code} onChange={(e) => void saveCurrency({ code: e.target.value as 'CNY' | 'USD' })}>
                <option value="CNY">人民币 ¥</option>
                <option value="USD">美元 $</option>
              </select>
            </div>
            <div className="row">
              <div>汇率<div className="muted small">模型价格按美元计，换成人民币时用这个汇率估算</div></div>
              <div className="choices">
                <span className="muted">1 美元 =</span>
                <input type="number" step="0.01" min="1" value={rate} onChange={(e) => setRate(e.target.value)}
                  onBlur={() => { const v = Number(rate); if (v > 0) void saveCurrency({ usdToCny: v }); else setRate(String(config.currency.usdToCny)); }} />
                <span className="muted">元</span>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}

function KeyRow({ provider, label, placeholder, valid, onSaved, setMsg }: {
  provider: string; label: string; placeholder: string; valid: (k: string) => boolean;
  onSaved: () => Promise<void>; setMsg: (m: string) => void;
}) {
  const [key, setKey] = useState('');
  const [has, setHas] = useState(false);
  useEffect(() => {
    void window.kaze.hasApiKey(provider).then(setHas);
  }, [provider]);
  const save = async () => {
    setMsg('正在保存并重启后台…');
    const c = await window.kaze.setApiKey(provider, key);
    resetConnection(c);
    setKey('');
    setHas(true);
    await onSaved();
    setMsg('已保存。Key 用系统钥匙串加密存在本机。');
  };
  return (
    <div className="row">
      <div>
        <div>{label}</div>
        <div className="muted small">{has ? '已设置' : '未设置'} · 只保存在这台电脑上</div>
      </div>
      <input type="password" value={key} placeholder={placeholder} onChange={(e) => setKey(e.target.value)} />
      <button className="btn-primary" disabled={!valid(key.trim())} onClick={() => void save()}>保存</button>
    </div>
  );
}

// ---------- 用量 ----------

export function Usage() {
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [behavior, setBehavior] = useState<Awaited<ReturnType<typeof api.behavior>> | null>();
  useEffect(() => {
    void api.usage(14).then(setRows);
    void api.behavior(14).then(setBehavior, () => setBehavior(null));
  }, []);
  const total = rows.reduce((s, r) => s + r.costUsd, 0);
  const names: Record<string, string> = { chat: '对话', title: '起标题', review: '后台复盘', rollover: '每日滚动', compact: '长对话压缩', cron: '定时任务', test: '测试连接', onboarding: '首次引导', note: '整理成笔记', approve: '独立审核与命令审批', route: '群聊挑人', 'project-route': '项目任务分派', subagent: '子代理调研/审查', 'commit-message': '生成提交消息', suggest: '下一步建议' };
  return (
    <div className="page usage-page">
      <div className="drag page-drag" />
      <h1>用量 · 近 14 天</h1>
      <Balances />
      <BehaviorPanel days={behavior} />
      <p className="muted usage-note">费用按模型目录价格估算，以服务商账单为准。合计 {formatCost(total)}</p>
      <section className="box">
        <div className="row head"><span>用途</span><span>调用</span><span>输入</span><span title="服务商报告的缓存读取量占总输入量的比例，分母含缓存写入">缓存命中</span><span>输出</span><span>费用</span></div>
        {rows.map((r) => (
          <div className="row" key={r.purpose}>
            <span>{names[r.purpose] ?? r.purpose}</span>
            <span>{r.calls}</span>
            <span>{formatTokens(r.input + r.cacheRead + (r.cacheWrite ?? 0))}</span>
            <span>{Math.round((r.cacheRead / Math.max(1, r.input + r.cacheRead + (r.cacheWrite ?? 0))) * 100)}%</span>
            <span>{formatTokens(r.output)}</span>
            <span>{formatCost(r.costUsd)}</span>
          </div>
        ))}
        {!rows.length && <div className="row muted">还没有用量</div>}
      </section>
    </div>
  );
}

/** 余额低于这个数就提醒一句 */
const LOW_BALANCE = 5;
const money = (n: number, currency: string) => `${currency === 'USD' ? '$' : '¥'}${n.toFixed(2)}`;

/** 账户余额：填了 Key 且支持查询的服务商（DeepSeek、Kimi）。都不支持时不显示 */
function Balances() {
  const [rows, setRows] = useState<BalanceRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      setRows(await api.balance());
    } catch {
      setRows([]);
    }
    setLoading(false);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  if (!rows?.length) return rows === null ? <section className="box balance"><div className="row muted">正在查询余额…</div></section> : null;
  return (
    <section className="box balance">
      {rows.map((b) => (
        <div className="row" key={b.provider}>
          <div className="balance-main">
            <span className="muted small">{b.providerName} 账户余额</span>
            {'error' in b ? (
              <span className="balance-error">查不到：{b.error}</span>
            ) : (
              <>
                <span className={`balance-total ${!b.available || b.total < LOW_BALANCE ? 'low' : ''}`}>{money(b.total, b.currency)}</span>
                <span className="muted small">
                  {b.granted !== null && b.toppedUp !== null && `赠送 ${money(b.granted, b.currency)} · 充值 ${money(b.toppedUp, b.currency)}`}
                  {!b.available ? ' · 余额不足，现在用不了，充值后就能继续' : b.total < LOW_BALANCE ? ' · 余额不多了' : ''}
                </span>
              </>
            )}
          </div>
          <div className="balance-actions">
            <a className="link small" href={b.topUpUrl}>去充值 →</a>
            <button className="btn-outline small" disabled={loading} onClick={() => void load()}>{loading ? '查询中…' : '刷新'}</button>
          </div>
        </div>
      ))}
    </section>
  );
}

// ---------- 改动记录 ----------

type Filter = 'all' | 'memory' | 'kaze' | 'user';
const ACTOR: Record<string, string> = { kaze: 'Kaze 写入', approved: '你批准', revert: '撤销操作', user: '你修改' };
const TOOL: Record<string, string> = { memory: '对话中记下', review: '后台复盘', rollover: '每日滚动', panel: '你在记忆面板修改', quick: '快速唤起里记的', 'session-note': '对话整理成笔记' };
// 技能也是记忆的一部分（「事情怎么做」），筛选时归到「记忆」
const MEMORY_TOOLS = new Set(['memory', 'review', 'rollover', 'panel', 'skill']);
const inKazeArea = (p: string) => p === 'Kaze' || p.startsWith('Kaze/');

/** 这条改动是谁、因为什么做的 */
export function changeLabel(e: JournalEntry): string {
  if (e.actor === 'revert') return ACTOR.revert;
  if (e.tool === 'skill') return e.actor === 'kaze' ? 'Kaze 改技能' : '你改技能';
  return (e.tool && TOOL[e.tool]) || ACTOR[e.actor] || e.actor;
}

export function Journal({ onOpenSession, onChanged }: { onOpenSession: (id: string) => void; onChanged: () => void }) {
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState<JournalDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => setEntries(await api.journal()), []);
  useEffect(() => {
    void reload();
  }, [reload]);

  const select = async (id: number) => {
    setError(null);
    setSelected(await api.journalEntry(id));
  };

  const revert = async (id: number) => {
    setError(null);
    try {
      await api.revert(id);
      await reload();
      onChanged();
      await select(id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const shown = entries.filter((e) =>
    filter === 'all' ? true
      : filter === 'memory' ? MEMORY_TOOLS.has(e.tool ?? '')
        : filter === 'kaze' ? inKazeArea(e.path) && !MEMORY_TOOLS.has(e.tool ?? '')
          : !inKazeArea(e.path) && !MEMORY_TOOLS.has(e.tool ?? ''));
  const groups = new Map<string, JournalEntry[]>();
  for (const e of shown) {
    const day = dayLabel(e.createdAt);
    groups.set(day, [...(groups.get(day) ?? []), e]);
  }

  return (
    <div className="journal">
      <div className="journal-list">
        <div className="drag page-drag" />
        <h1>改动记录</h1>
        <p className="muted">Kaze 对你笔记文件夹的每一次写入都在这里，都可以撤销。</p>
        <div className="filters">
          {(['all', 'memory', 'kaze', 'user'] as Filter[]).map((f) => (
            <button key={f} className={`filter ${filter === f ? 'active' : ''}`} onClick={() => setFilter(f)}>
              {{ all: '全部', memory: '记忆', kaze: 'Kaze 新建的笔记', user: '你的笔记' }[f]}
            </button>
          ))}
        </div>
        {error && <p className="error">{error}</p>}
        {!shown.length && <p className="muted">还没有改动。</p>}
        {[...groups].map(([day, list]) => (
          <div key={day}>
            <div className="day">{day}</div>
            {list.map((e) => (
              <div key={e.id} className={`entry ${selected?.id === e.id ? 'active' : ''} ${e.revertedBy ? 'reverted' : ''}`}>
                <button className="entry-main" onClick={() => void select(e.id)}>
                  <div className="entry-title">{e.summary}</div>
                  <div className="entry-sub">{e.path} · {changeLabel(e)}{e.revertedBy ? ' · 已撤销' : ''}</div>
                </button>
                <span className="entry-time">{time(e.createdAt)}</span>
                {!e.revertedBy && e.actor !== 'revert' && <button className="link" onClick={() => void revert(e.id)}>撤销</button>}
              </div>
            ))}
          </div>
        ))}
      </div>
      <aside className="journal-detail">
        <div className="drag page-drag" />
        {selected ? (
          <>
            <h2>{selected.summary}</h2>
            <div className="muted small">{selected.path} · {dayLabel(selected.createdAt)} {time(selected.createdAt)} · {changeLabel(selected)}</div>
            {selected.reason && <div className="small">原因：{selected.reason}</div>}
            <Diff text={selected.diff} />
            {selected.session && (
              <button className="link small" onClick={() => onOpenSession(selected.session!.id)}>来自对话：{selected.session.title}</button>
            )}
            <div className="spacer" />
            <div className="actions">
              {selected.afterHash && <button className="btn-outline" onClick={() => void window.kaze.openNote(`${selected.root}/${selected.path}`)}>打开文件</button>}
              {!selected.revertedBy && selected.actor !== 'revert' && (
                <button className="btn-primary" onClick={() => void revert(selected.id)}>恢复到改动前</button>
              )}
            </div>
          </>
        ) : (
          <p className="muted">选一条记录查看改了什么。</p>
        )}
      </aside>
    </div>
  );
}

export function dayLabel(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const diff = Math.round((new Date(today.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000);
  return diff === 0 ? '今天' : diff === 1 ? '昨天' : d.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
}

export function time(ms: number): string {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

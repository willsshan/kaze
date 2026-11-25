import { useCallback, useEffect, useState } from 'react';
import { api, resetConnection, type ProviderInfo } from './api.ts';

// 选模型服务商：首次引导第一步和设置页共用。
// 选一家 → 填 Key → 保存并测试；也可以接自定义的 OpenAI / Anthropic 兼容地址，本机在跑 magpie 时一键接入。
type Test = { kind: 'idle' | 'testing' | 'ok' | 'error'; msg?: string };

export function ProviderSetup({ mode, onReady, onChanged }: { mode: 'onboarding' | 'settings'; onReady?: (ok: boolean) => void; onChanged?: () => void }) {
  const [list, setList] = useState<ProviderInfo[] | null>(null);
  const [magpie, setMagpie] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [test, setTest] = useState<Test>({ kind: 'idle' });

  const reload = useCallback(async () => {
    const r = await api.providers();
    setList(r.providers);
    setMagpie(r.magpie && !r.providers.some((p) => p.id === 'magpie'));
    setSel((s) => s ?? r.providers.find((p) => p.isDefault)?.id ?? r.providers[0]?.id ?? null);
    return r.providers;
  }, []);
  useEffect(() => { void reload(); }, [reload]);

  /** 测一家；引导里测通了就直接设为默认 */
  const check = async (id: string) => {
    setTest({ kind: 'testing' });
    const r = await api.testModel(id);
    if (!r.ok) {
      await reload();
      setTest({ kind: 'error', msg: r.error });
      onChanged?.();
      onReady?.(false);
      return;
    }
    if (mode === 'onboarding') await api.setDefaultProvider(id);
    await reload();
    setTest({ kind: 'ok', msg: `连接成功（${r.model}）${mode === 'onboarding' ? '，Kaze 会用它和你对话' : '，现在可在下方或对话输入框左下角随时切换'}` });
    onChanged?.();
    onReady?.(true);
  };

  const connectMagpie = async () => {
    setTest({ kind: 'testing' });
    try {
      await api.saveCustomProvider({ id: 'magpie' });
      setSel('magpie');
      await check('magpie');
    } catch (e) {
      setTest({ kind: 'error', msg: (e as Error).message });
    }
  };

  if (!list) return null;
  const current = list.find((p) => p.id === sel);

  return (
    <div className="prov">
      {magpie && (
        <div className="prov-magpie">
          <span className="prov-magpie-dot" />
          <div><strong>检测到本机在运行 magpie</strong><span className="muted small">可以直接用它里面配好的模型，不用再填 Key</span></div>
          <button className="btn-primary" disabled={test.kind === 'testing'} onClick={() => void connectMagpie()}>一键接入</button>
        </div>
      )}
      <div className="prov-grid">
        {list.map((p) => (
          <button key={p.id} className={`prov-card ${sel === p.id ? 'on' : ''}`} onClick={() => { setSel(p.id); setTest({ kind: 'idle' }); }}>
            <span className="prov-name">{p.name}{p.isDefault && <em className="prov-default">默认</em>}</span>
            <span className="prov-hint">{p.hint}</span>
            {p.hasKey && <span className="prov-on" title="已连接" />}
          </button>
        ))}
        <button className={`prov-card dashed ${sel === 'new' ? 'on' : ''}`} onClick={() => { setSel('new'); setTest({ kind: 'idle' }); }}>
          <span className="prov-name">自定义接口</span>
          <span className="prov-hint">OpenAI / Anthropic 兼容地址</span>
        </button>
      </div>

      {sel === 'new' || current?.kind === 'custom' ? (
        <CustomForm
          key={sel}
          initial={current?.kind === 'custom' ? current : null}
          onSaved={async (id) => { await reload(); setSel(id); onChanged?.(); await check(id); }}
          onDeleted={async () => { setSel(null); await reload(); onChanged?.(); }}
        />
      ) : current && (
        <KeyForm p={current} busy={test.kind === 'testing'} onSaved={() => check(current.id)} />
      )}

      {test.kind === 'testing' && <div className="muted small">正在连接…</div>}
      {test.kind === 'ok' && <div className="onb-ok">✓ {test.msg}</div>}
      {test.kind === 'error' && <div className="error">{test.msg}</div>}
      {mode === 'settings' && current && current.hasKey && !current.isDefault && test.kind !== 'testing' && (
        <div className="prov-actions">
          <button className="btn-outline" onClick={() => void api.setDefaultProvider(current.id).then(reload).then(() => { onChanged?.(); onReady?.(true); setTest({ kind: 'ok', msg: `已把 ${current.name} 设为默认：新对话用它的主模型，后台整理用它的小模型` }); })}>设为默认</button>
          <span className="muted small">默认服务商：新对话用它的主模型，后台整理记忆用它便宜的小模型</span>
        </div>
      )}
    </div>
  );
}

function KeyForm({ p, busy, onSaved }: { p: ProviderInfo; busy: boolean; onSaved: () => Promise<void> }) {
  const [key, setKey] = useState('');
  const save = async () => {
    if (key.trim()) {
      resetConnection(await window.kaze.setApiKey(p.id, key.trim()));
      setKey('');
    }
    await onSaved();
  };
  return (
    <label className="field">
      <span>{p.name} API Key{p.hasKey && <em>已经填过了，可以直接测试，或者填一个新的替换</em>}</span>
      <div className="onb-key">
        <input type="password" value={key} placeholder={p.hasKey ? '••••••••（已保存）' : p.keyPlaceholder} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (key.trim() || p.hasKey)) void save(); }} />
        <button className="btn-outline" disabled={busy || (!key.trim() && !p.hasKey)} onClick={() => void save()}>{key.trim() ? '保存并测试' : '测试连接'}</button>
      </div>
      {p.keyUrl && <a className="link small prov-keylink" href={p.keyUrl}>还没有 Key？去 {p.name} 的网站创建 →</a>}
    </label>
  );
}

function CustomForm({ initial, onSaved, onDeleted }: { initial: ProviderInfo | null; onSaved: (id: string) => Promise<void>; onDeleted: () => Promise<void> }) {
  const [f, setF] = useState({ name: initial?.name ?? '', api: initial?.api ?? ('openai' as 'openai' | 'anthropic'), baseUrl: initial?.baseUrl ?? '', key: '' });
  const [models, setModels] = useState<string[]>(initial?.models ?? []);
  const [found, setFound] = useState<string[] | null>(null);
  const [manual, setManual] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const isMagpie = initial?.id === 'magpie';

  const fetchList = async () => {
    setError(null);
    setBusy(true);
    try {
      const r = await api.fetchModels({ baseUrl: f.baseUrl, api: f.api, key: f.key || undefined, provider: initial?.id });
      setFound(r.models);
      if (!r.models.length) setError('这个地址没有返回模型列表，可以在下面手动填模型名');
    } catch (e) {
      setError(`${(e as Error).message}。也可以在下面手动填模型名`);
      setFound([]);
    } finally {
      setBusy(false);
    }
  };
  const all = [...new Set([...models, ...manual.split(/[,，\s]+/).map((m) => m.trim()).filter(Boolean)])];
  const save = async () => {
    setError(null);
    setBusy(true);
    try {
      const p = await api.saveCustomProvider({ id: initial?.id, name: f.name, api: f.api, baseUrl: f.baseUrl, models: all });
      if (f.key.trim()) resetConnection(await window.kaze.setApiKey(p.id, f.key.trim()));
      await onSaved(p.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="prov-custom">
      {!isMagpie && (
        <>
          <div className="prov-row">
            <label className="field"><span>名字</span><input value={f.name} placeholder="比如：公司的模型网关" onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
            <div className="field"><span>接口类型</span>
              <div className="seg-ctl">
                <button className={f.api === 'openai' ? 'on' : ''} onClick={() => setF({ ...f, api: 'openai' })}>OpenAI 兼容</button>
                <button className={f.api === 'anthropic' ? 'on' : ''} onClick={() => setF({ ...f, api: 'anthropic' })}>Anthropic 兼容</button>
              </div>
            </div>
          </div>
          <label className="field"><span>地址</span><input className="mono" value={f.baseUrl} placeholder={f.api === 'openai' ? 'https://example.com/v1' : 'https://example.com'} spellCheck={false} onChange={(e) => setF({ ...f, baseUrl: e.target.value })} /></label>
          <label className="field"><span>API Key{initial?.hasKey && <em>已保存，不改就留空</em>}</span>
            <input type="password" value={f.key} placeholder={initial?.hasKey ? '••••••••（已保存）' : '没有就留空'} onChange={(e) => setF({ ...f, key: e.target.value })} />
          </label>
        </>
      )}
      <div className="field">
        <span>要用的模型<em>第一个当主模型，最后一个用来做后台杂活（选个便宜的）</em></span>
        <div className="prov-models">
          {all.map((m) => <span key={m} className="prov-model">{m}<button title="去掉" onClick={() => { setModels(models.filter((x) => x !== m)); setManual(manual.split(/[,，\s]+/).filter((x) => x !== m).join(' ')); }}>×</button></span>)}
          {!all.length && <span className="muted small">还没选模型</span>}
        </div>
        {found && found.length > 0 && (
          <div className="prov-found">
            {found.slice(0, 80).map((m) => (
              <button key={m} className={models.includes(m) ? 'on' : ''} onClick={() => setModels(models.includes(m) ? models.filter((x) => x !== m) : [...models, m])}>{m}</button>
            ))}
          </div>
        )}
        <div className="onb-key">
          <input className="mono" value={manual} placeholder="手动填模型名，多个用空格分开" spellCheck={false} onChange={(e) => setManual(e.target.value)} />
          <button className="btn-outline" disabled={busy || !f.baseUrl.trim()} onClick={() => void fetchList()}>获取模型列表</button>
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="prov-actions">
        <button className="btn-primary" disabled={busy || !f.name.trim() || !f.baseUrl.trim() || !all.length} onClick={() => void save()}>{busy ? '保存中…' : '保存并测试'}</button>
        {initial && <button className="link small danger" onClick={() => { if (confirm(`删除「${initial.name}」？`)) void api.deleteCustomProvider(initial.id).then(onDeleted).catch((e: Error) => setError(e.message)); }}>删除这个接口</button>}
      </div>
    </div>
  );
}

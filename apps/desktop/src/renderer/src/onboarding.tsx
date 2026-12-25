import { useEffect, useRef, useState } from 'react';
import { api, type NotesInfo } from './api.ts';
import { ProviderSetup } from './providers.tsx';
import { AgentAvatar } from './agents.tsx';

// 首次引导：连接模型 → 记忆放在哪里 → 认识一下。任何一步都能在设置里再改。
const STEPS = ['连接模型', '记忆放在哪里', '认识一下'];
const home = (p: string) => p.replace(/^\/Users\/[^/]+/, '~');

export function Onboarding({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(0);
  const finish = async () => {
    await api.updateSettings({ onboarded: true }).catch(() => {});
    onDone();
  };
  return (
    <div className="onb">
      <div className="drag onb-drag" />
      <div className="onb-brand"><AgentAvatar agent={null} size={30} /><span>Kaze <em>風</em></span></div>
      <ol className="onb-steps">
        {STEPS.map((s, i) => (
          <li key={s} className={i < step ? 'done' : i === step ? 'on' : ''}>
            <span className="onb-num">
              {i < step ? <svg width="12" height="12" viewBox="0 0 12 12"><path d="M2.5 6.2 5 8.5l4.5-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg> : i + 1}
            </span>
            {s}
          </li>
        ))}
      </ol>
      <div key={step} className={`onb-card ${step === 2 ? 'wide' : ''}`}>
        {step === 0 && <ModelStep onNext={() => setStep(1)} />}
        {step === 1 && <VaultStep onBack={() => setStep(0)} onNext={() => setStep(2)} />}
        {step === 2 && <IntroStep onFinish={() => void finish()} />}
      </div>
    </div>
  );
}

function ModelStep({ onNext }: { onNext: () => void }) {
  const [ready, setReady] = useState(false);
  return (
    <>
      <h1>先连接一个模型</h1>
      <p className="onb-lead">Kaze 需要大模型来理解和回答。选一家服务商、填上 API Key 就行；Key 用系统钥匙串加密，只保存在这台电脑上。不知道选哪家的话，DeepSeek 中文好又便宜。</p>
      <ProviderSetup mode="onboarding" onReady={setReady} />
      <div className="onb-foot">
        <span className="muted small">以后可以在「设置 → 模型服务」里换，或者再加几家</span>
        <button className="btn-primary" disabled={!ready} onClick={onNext}>继续</button>
      </div>
    </>
  );
}

function VaultStep({ onBack, onNext }: { onBack: () => void; onNext: () => void }) {
  const [info, setInfo] = useState<NotesInfo | null>(null);
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [newPath, setNewPath] = useState('');
  const [existing, setExisting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api.notes().then((n) => {
      setInfo(n);
      setNewPath(n.suggested);
      if (n.path) { setMode('existing'); setExisting(n.path); }
      else if (n.obsidian.length) setExisting(n.obsidian[0]);
    });
  }, []);

  const pick = async (forNew: boolean) => {
    const dir = await window.kaze.pickFolder(forNew ? '选择在哪里新建 Kaze 文件夹' : '选择你的笔记文件夹');
    if (!dir) return;
    if (forNew) setNewPath(`${dir.replace(/\/$/, '')}/Kaze`);
    else { setExisting(dir); setMode('existing'); }
  };
  const next = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.setNotes(mode === 'new' ? newPath : existing, mode === 'new');
      onNext();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  if (!info) return null;
  const choices = [...new Set([...(info.path ? [info.path] : []), ...info.obsidian, ...(existing ? [existing] : [])])];

  return (
    <>
      <h1>Kaze 的记忆放在哪里？</h1>
      <p className="onb-lead">Kaze 记住的每件事都会写成普通的 Markdown 文件。你随时可以打开、修改；哪天不用 Kaze 了，这些笔记也还在你手里。</p>
      <div className="onb-options">
        <button className={`onb-option ${mode === 'new' ? 'on' : ''}`} onClick={() => setMode('new')}>
          <span className="onb-radio" />
          <strong>我还没有笔记库，帮我新建</strong>
          <span className="muted">适合大多数人。Kaze 会新建一个文件夹，在里面写日记、记下你的偏好。</span>
          <span className="onb-path" onClick={(e) => { e.stopPropagation(); void pick(true); }}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.5 1.5h4.5A1.5 1.5 0 0 1 14 6v5.5a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5Z" /></svg>
            {home(newPath)} <em>更改</em>
          </span>
        </button>
        <button className={`onb-option ${mode === 'existing' ? 'on' : ''}`} onClick={() => (existing ? setMode('existing') : void pick(false))}>
          <span className="onb-radio" />
          <strong>接入我已有的笔记库</strong>
          <span className="muted">支持 Obsidian、Logseq，或任何装着 Markdown 文件的文件夹。Kaze 只在自己的 Kaze/ 目录里自由写，改你的笔记前会先问你。</span>
          {choices.map((p) => (
            <span key={p} className={`onb-path ${mode === 'existing' && existing === p ? 'sel' : ''}`} onClick={(e) => { e.stopPropagation(); setExisting(p); setMode('existing'); }}>
              {info.obsidian.includes(p) ? '检测到 Obsidian 库：' : ''}{home(p)}
            </span>
          ))}
          <span className="onb-path ghost" onClick={(e) => { e.stopPropagation(); void pick(false); }}>选择其他文件夹…</span>
        </button>
      </div>
      <div className="onb-note">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M8 1.8 13 3.6v4c0 3-2.2 5.3-5 6.6-2.8-1.3-5-3.6-5-6.6v-4Z" /></svg>
        笔记只保存在这台电脑上。只有对话时用到的片段会发给你选的模型。
      </div>
      {error && <p className="error">{error}</p>}
      <div className="onb-foot">
        <button className="link small" onClick={onBack}>上一步</button>
        <button className="btn-primary" disabled={busy || (mode === 'existing' && !existing)} onClick={() => void next()}>{busy ? '正在准备…' : '继续'}</button>
      </div>
    </>
  );
}

type Line = { who: 'kaze' | 'me'; text: string };
const QUESTIONS: { kind: 'name' | 'doing' | 'style'; ask: (name: string) => string; hint: string }[] = [
  { kind: 'name', ask: () => '你好，我是 Kaze。我该怎么称呼你？', hint: '比如：叫我小林就行' },
  { kind: 'doing', ask: (n) => `好的${n ? ` ${n}` : ''}。最近主要在忙什么？`, hint: '工作、学习、兴趣都可以' },
  { kind: 'style', ask: () => '有什么习惯希望我注意吗？比如回答的长短、语气。', hint: '比如：先给结论，别太长' },
];

function IntroStep({ onFinish }: { onFinish: () => void }) {
  const [lines, setLines] = useState<Line[]>([{ who: 'kaze', text: QUESTIONS[0].ask('') }]);
  const [q, setQ] = useState(0);
  const [input, setInput] = useState('');
  const [about, setAbout] = useState('# 关于我\n\n## 基本\n\n## 偏好\n\n## 长期情况\n');
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = useRef('');
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => { void endRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }, [lines]);
  useEffect(() => { void api.memory('kaze').then((m) => { if (m.available) setAbout(m.files.about.content); }).catch(() => {}); }, []);

  const send = async () => {
    const text = input.trim();
    if (!text || busy || q >= QUESTIONS.length) return;
    setInput('');
    setBusy(true);
    setError(null);
    setLines((l) => [...l, { who: 'me', text }]);
    try {
      const r = await api.intro(QUESTIONS[q].kind, text);
      if (r.name) name.current = r.name;
      setAbout(r.about);
      setFresh(r.line);
      const next = q + 1;
      setQ(next);
      setLines((l) => [...l, { who: 'kaze', text: next < QUESTIONS.length ? QUESTIONS[next].ask(name.current) : `记下了。以后有什么想让我记住的，直接说「记住……」就行。${name.current ? `很高兴认识你，${name.current}。` : ''}` }]);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const done = q >= QUESTIONS.length;

  return (
    <>
      <h1>认识一下</h1>
      <p className="onb-lead">聊几句，Kaze 会把你说的整理进「关于我」。右边就是它正在写的文件，以后在「记忆」里随时能改。</p>
      <div className="intro">
        <div className="intro-chat">
          <div className="intro-lines">
            {lines.map((l, i) => (
              l.who === 'kaze'
                ? <div key={i} className="intro-kaze"><AgentAvatar agent={null} size={26} /><span>{l.text}</span></div>
                : <div key={i} className="intro-me"><span>{l.text}</span></div>
            ))}
            {busy && <div className="intro-kaze"><AgentAvatar agent={null} size={26} className="live" state="think" /><span className="typing"><i /><i /><i /></span></div>}
            <div ref={endRef} />
          </div>
          {!done && (
            <div className="intro-input">
              <input value={input} placeholder={QUESTIONS[q].hint} autoFocus disabled={busy} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void send(); }} />
              <button className="send" disabled={!input.trim() || busy} onClick={() => void send()} title="发送">
                <svg width="16" height="16" viewBox="0 0 16 16"><path d="M8 13V3.5M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
              </button>
            </div>
          )}
          {error && <p className="error">{error}</p>}
        </div>
        <div className="intro-file">
          <div className="intro-file-head"><strong>关于我.md</strong>{busy && <span className="writing">正在写入</span>}</div>
          <div className="intro-file-body">
            {about.split('\n').filter((l, i, a) => l.trim() || (i > 0 && a[i - 1].trim())).map((l, i) => (
              <div key={i} className={`${/^#/.test(l) ? 'h' : ''} ${fresh && l.includes(fresh) ? 'fresh' : ''}`}>{l || ' '}</div>
            ))}
          </div>
        </div>
      </div>
      <div className="onb-foot">
        <button className="link small" onClick={onFinish}>{done ? '' : '跳过，以后再聊'}</button>
        <button className={done ? 'btn-primary' : 'btn-outline'} onClick={onFinish}>完成，开始使用</button>
      </div>
    </>
  );
}

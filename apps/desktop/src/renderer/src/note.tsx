import { useEffect, useRef, useState } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { api, type NoteDraft, type NoteInfo, type NoteKind } from './api.ts';

// 「整理成笔记」：一点就开始写，边写边显示；写完可以换类型重写、补充要求、直接改，
// 选好位置再保存。保存走写入日志，在「改动记录」里能撤销。

type Phase =
  | { kind: 'writing'; text: string }
  | { kind: 'ready'; draft: NoteDraft }
  | { kind: 'error'; message: string; text: string }
  | { kind: 'saved'; path: string; abs: string; updated: boolean };

const KIND_HINT: Record<NoteKind, string> = {
  auto: '看对话内容自动选结构',
  bug: '现象 → 排查过程 → 根因 → 解决 → 经验',
  howto: '目标 → 前提 → 步骤 → 注意事项',
  decision: '背景 → 方案对比 → 结论 → 后续',
  learn: '一句话总结 → 要点 → 细节与例子',
};

/** 去掉 YAML 头，预览时只看正文 */
const stripFront = (md: string) => md.replace(/^---\n[\s\S]*?\n---\n+/, '');
const splitPath = (p: string) => {
  const i = p.lastIndexOf('/');
  return { folder: i >= 0 ? p.slice(0, i) : '', name: (i >= 0 ? p.slice(i + 1) : p).replace(/\.md$/i, '') };
};

export function NoteDialog({ sessionId, onClose, onSaved }: { sessionId: string; onClose: () => void; onSaved?: () => void }) {
  const [info, setInfo] = useState<NoteInfo | null>(null);
  const [kind, setKind] = useState<NoteKind>('auto');
  const [focus, setFocus] = useState('');
  const [phase, setPhase] = useState<Phase>({ kind: 'writing', text: '' });
  const [tab, setTab] = useState<'preview' | 'edit'>('preview');
  const [content, setContent] = useState('');
  const [folder, setFolder] = useState('');
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const abortRef = useRef<() => void>(() => {});
  const bodyRef = useRef<HTMLDivElement>(null);

  const generate = (k: NoteKind = kind) => {
    abortRef.current();
    setPhase({ kind: 'writing', text: '' });
    setTab('preview');
    setSaveError(null);
    let text = '';
    let finished = false;
    const { done, abort } = api.noteDraft(sessionId, { kind: k, focus: focus.trim() || undefined }, (e) => {
      if (e.type === 'delta') { text += e.text; setPhase({ kind: 'writing', text }); }
      else if (e.type === 'draft') {
        finished = true;
        setContent(e.draft.content);
        const p = splitPath(e.draft.path);
        setFolder(p.folder);
        setName(p.name);
        setPhase({ kind: 'ready', draft: e.draft });
      } else if (e.type === 'error') { finished = true; setPhase({ kind: 'error', message: e.message, text }); }
    });
    abortRef.current = abort;
    done.catch((err: Error) => {
      if (err.name !== 'AbortError' && !finished) setPhase({ kind: 'error', message: err.message, text });
    });
  };

  // 打开就开始整理；关掉时停止
  useEffect(() => {
    void api.noteInfo(sessionId).then((i) => {
      setInfo(i);
      if (i.vault) generate('auto');
    }).catch((e: Error) => setPhase({ kind: 'error', message: e.message, text: '' }));
    return () => abortRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // 写的时候跟着滚到底
  useEffect(() => {
    if (phase.kind === 'writing') bodyRef.current?.scrollTo({ top: bodyRef.current.scrollHeight });
  }, [phase]);
  // 写完回到开头，从标题开始看
  useEffect(() => {
    if (phase.kind === 'ready') bodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [phase.kind]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && phase.kind !== 'ready' && !saving) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [phase.kind, saving, onClose]);

  const path = `${folder.trim().replace(/^\/+|\/+$/g, '')}${folder.trim() ? '/' : ''}${name.trim().replace(/\.md$/i, '')}.md`;
  const updating = phase.kind === 'ready' && !!phase.draft.existing && path === phase.draft.existing;

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const r = await api.saveNote(sessionId, path, content);
      setPhase({ kind: 'saved', ...r });
      onSaved?.();
    } catch (e) {
      setSaveError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const writing = phase.kind === 'writing';
  return (
    <div className="overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && phase.kind !== 'ready') onClose(); }}>
      <div className="dialog note-dialog" role="dialog" aria-modal="true" aria-label="整理成笔记">
        <div className="note-head">
          <div className="dialog-icon note">
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 2.75h7.5L16 6.25v11H5Z" /><path d="M12.5 2.75v3.5H16M7.75 10h5.5M7.75 13h3.5" /></svg>
          </div>
          <div className="note-head-text">
            <div className="dialog-title">整理成笔记</div>
            <div className="muted small">把这次对话的来龙去脉写成一篇笔记，存进你的笔记库，以后能搜到、能复用</div>
          </div>
          <button className="note-close" title="关闭" onClick={() => { abortRef.current(); onClose(); }}>
            <svg width="12" height="12" viewBox="0 0 12 12"><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
          </button>
        </div>

        {info && !info.vault ? (
          <div className="note-empty">还没有连接笔记文件夹。先到「设置 → 笔记文件夹」里新建或选一个，再来整理。</div>
        ) : phase.kind === 'saved' ? (
          <div className="note-saved">
            <div className="note-saved-mark">
              <svg width="26" height="26" viewBox="0 0 26 26"><path d="M7 13.5 11 17.5 19 9" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </div>
            <strong>{phase.updated ? '笔记已更新' : '已存进笔记库'}</strong>
            <code>{phase.path}</code>
            <span className="muted small">在「改动记录」里能看到这次写入，不满意可以撤销。再整理这个对话时，会默认更新这一篇。</span>
            <div className="note-saved-actions">
              <button className="btn-outline" onClick={() => void window.kaze.openNote(phase.abs)}>打开笔记</button>
              <button className="btn-primary" onClick={onClose}>完成</button>
            </div>
          </div>
        ) : (
          <>
            <div className="note-controls">
              <div className="seg-ctl small">
                {info && (Object.keys(info.kinds) as NoteKind[]).map((k) => (
                  <button key={k} className={kind === k ? 'on' : ''} title={KIND_HINT[k]} disabled={writing} onClick={() => { setKind(k); generate(k); }}>{info.kinds[k]}</button>
                ))}
              </div>
              <div className="note-focus">
                <input value={focus} placeholder="补充要求（可不填），比如：重点写怎么定位到的" disabled={writing} onChange={(e) => setFocus(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) generate(); }} />
                <button className="btn-outline" disabled={writing} onClick={() => generate()}>重新整理</button>
              </div>
            </div>

            <div className="note-paper-wrap">
              {phase.kind === 'ready' && (
                <div className="note-tabs">
                  <button className={tab === 'preview' ? 'on' : ''} onClick={() => setTab('preview')}>预览</button>
                  <button className={tab === 'edit' ? 'on' : ''} onClick={() => setTab('edit')}>编辑</button>
                  {phase.draft.tags.length > 0 && <span className="note-tags">{phase.draft.tags.map((t) => <span key={t}>#{t}</span>)}</span>}
                </div>
              )}
              {phase.kind === 'ready' && tab === 'edit' ? (
                <textarea className="note-editor" value={content} spellCheck={false} onChange={(e) => setContent(e.target.value)} />
              ) : (
                <div className={`note-paper ${writing ? 'writing' : ''}`} ref={bodyRef}>
                  {writing && !phase.text && (
                    <div className="note-wait"><span className="typing"><i /><i /><i /></span>正在读这次对话，理一理思路…</div>
                  )}
                  <div className="answer">
                    <Markdown remarkPlugins={[remarkGfm]}>
                      {phase.kind === 'ready' ? stripFront(content) : phase.kind === 'error' ? phase.text : phase.kind === 'writing' ? phase.text.replace(/^(标签|tags)\s*[:：].*$/im, '') : ''}
                    </Markdown>
                    {writing && phase.text && <span className="note-caret" />}
                  </div>
                </div>
              )}
            </div>

            {phase.kind === 'error' && <div className="error">{phase.message}</div>}
            {phase.kind === 'ready' && phase.draft.redacted > 0 && (
              <div className="note-warn">已把 {phase.draft.redacted} 处像密码、密钥的内容换成了 ***，保存前可以在「编辑」里再检查一下</div>
            )}

            <div className="note-foot">
              <div className="note-where">
                <span className="muted small">保存到</span>
                <input className="note-folder" list="note-folders" value={folder} placeholder="笔记库根目录" spellCheck={false} disabled={phase.kind !== 'ready'} onChange={(e) => setFolder(e.target.value)} />
                <datalist id="note-folders">{info?.folders.map((f) => <option key={f} value={f} />)}</datalist>
                <span className="muted">/</span>
                <input className="note-name" value={name} spellCheck={false} disabled={phase.kind !== 'ready'} onChange={(e) => setName(e.target.value)} />
                <span className="muted small">.md</span>
              </div>
              <button className="btn-primary" disabled={phase.kind !== 'ready' || saving || !name.trim()} onClick={() => void save()}>
                {saving ? '保存中…' : updating ? '更新原笔记' : '保存到笔记库'}
              </button>
            </div>
            {updating && <div className="muted small note-hint">这个对话之前整理过这篇，会用新内容覆盖它（可以在改动记录里撤销）。想另存一篇，改个文件名就行。</div>}
            {saveError && <div className="error">{saveError}</div>}
          </>
        )}
      </div>
    </div>
  );
}

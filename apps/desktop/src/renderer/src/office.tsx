import { lazy, Suspense, useState } from 'react';
import type { OfficeFile, OfficeInput, Slide } from '@kaze/core';
import { CopyButton, formatBytes } from './bits.tsx';
import { FilePane } from './file-pane.tsx';
import { OfficeEditor, columnName } from './office-editor.tsx';

const PdfPreview = lazy(() => import('./pdf-preview.tsx'));
const formats = {
  word: ['W', 'Word 文档', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  excel: ['X', 'Excel 工作簿', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ppt: ['P', 'PowerPoint 演示文稿', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  pdf: ['PDF', 'PDF 文档', 'application/pdf'],
};

function Download({ file }: { file: OfficeFile }) {
  function download() {
    const bytes = Uint8Array.from(atob(file.base64), c => c.charCodeAt(0));
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([bytes], { type: formats[file.kind][2] }));
    link.download = file.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }
  return <button type="button" className="fd-act-btn" onClick={download} title={`下载 ${file.filename}`}>下载</button>;
}

export function OfficeCard({ file, onPreview }: { file: OfficeFile; onPreview?: (file: OfficeFile) => void }) {
  const [icon, label] = formats[file.kind];
  return <div className="word-card">
    <button className="word-open" type="button" title={`预览 ${file.filename}`} onClick={() => onPreview?.(file)}>
      <span className={'word-icon ' + file.kind} aria-hidden>{icon}</span>
      <span className="fd-title-wrap">
        <span className="fd-title">{file.filename}</span>
        <span className="fd-sub muted">{label} · {formatBytes(file.size)} · 点击预览</span>
      </span>
    </button>
    <Download file={file} />
  </div>;
}

function SlideView({ slide, index, total }: { slide: Slide; index: number; total: number }) {
  const hero = !index && slide.points.length <= 2;
  return <div className="slide-frame">
    <section className={'slide-page' + (!index ? ' cover' : '') + (hero ? ' hero' : '')}>
      <div className="slide-number">{String(index + 1).padStart(2, '0')} / {String(total).padStart(2, '0')}</div>
      <h2 style={{ fontSize: slide.title.length > 26 ? '2.6cqw' : hero ? '3.85cqw' : '3.23cqw' }}>{slide.title}</h2>
      {slide.points.map((s, i) => <div key={i} className="slide-point" style={{
        fontSize: s.length > 40 || slide.points.length > 5 ? '1.67cqw' : '2.19cqw',
        height: Math.min(8.85, 38.25 / slide.points.length) + 'cqw',
      }}>{s}</div>)}
    </section>
  </div>;
}

function PreviewBody({ file, index }: { file: OfficeFile; index: number }) {
  if (file.kind === 'pdf') return <Suspense fallback={<div className="fd-empty">正在读取 PDF…</div>}>
    <PdfPreview data={file.base64} index={index}/>
  </Suspense>;
  if (file.kind === 'ppt') return <SlideView slide={file.slides[index]} total={file.slides.length} index={index}/>;
  if (file.kind === 'excel') {
    const { rows } = file.sheets[index];
    return <div className="office-grid"><table>
      <thead><tr><th/>{rows[0].map((_, i) => <th key={i}>{columnName(i)}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={i}><th>{i + 1}</th>{row.map((value, j) =>
        <td key={j} className={typeof value === 'number' ? 'numeric' : ''}>{String(value)}</td>)}</tr>)}</tbody>
    </table></div>;
  }
  const head = file.letterhead;
  return <article className={'word-paper' + (head ? ' official' : '')}>
    {head && <header><strong>{head.issuer}</strong><div>{head.number}</div></header>}
    <h1>{file.title}</h1>
    {file.blocks.map((block, i) => block.kind === 'table'
      ? <div className="word-table" key={i}><table><tbody>
          {block.rows.map((row, j) => <tr key={j}>{row.map((cell, k) => j === 0
            ? <th scope="col" key={k}>{cell}</th> : <td key={k}>{cell}</td>)}</tr>)}
        </tbody></table></div>
      : block.kind === 'heading' ? <h2 key={i}>{block.text}</h2> : <p key={i}>{block.text}</p>)}
    {head && <footer>{head.issuer}<br/>{head.date}</footer>}
  </article>;
}

export function toDraft(file: OfficeFile): OfficeInput {
  const { kind, title } = file;
  if (kind === 'excel') return { kind, title, sheets: file.sheets };
  if (kind === 'ppt') return { kind, title, slides: file.slides };
  if (file.kind === 'pdf') return { kind, title, content: file.source };
  return { kind: 'word', title, letterhead: file.letterhead, content: file.source ?? file.blocks.map(b =>
    b.kind === 'table' ? b.rows.map(r => r.join('\t')).join('\n') : b.text).join('\n') };
}

export function OfficePreview({ file, onClose, onSave, drafts }: {
  file: OfficeFile; onClose: () => void; onSave?: (draft: OfficeInput) => Promise<void>; drafts?: Map<string, OfficeInput>;
}) {
  const revision = file.revision;
  const [draft, setDraft] = useState(() => revision ? drafts?.get(revision) : undefined);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [index, select] = useState(0);
  const [zoom, setZoom] = useState(100);
  const paged = file.kind === 'ppt' || file.kind === 'pdf';
  const pages = file.kind === 'pdf' ? file.pages : file.kind === 'ppt' ? file.slides.length : 1;
  const text = draft ? '' : file.kind === 'excel' ? file.sheets[index].rows.map(r => r.join('\t')).join('\n')
    : file.kind === 'ppt' ? file.slides.map(s => [s.title, ...s.points].join('\n')).join('\n\n')
    : file.kind === 'word' ? [...(file.letterhead ? [file.letterhead.issuer, file.letterhead.number] : []), file.title, ...file.blocks.map(b => b.kind === 'table' ? b.rows.map(r => r.join('\t')).join('\n') : b.text),
      ...(file.letterhead ? [file.letterhead.issuer, file.letterhead.date] : [])].join('\n')
    : file.title + '\n' + file.source;
  function change(next: OfficeInput) {
    if (revision) drafts?.set(revision, next);
    setDraft(next);
  }
  async function save() {
    if (!draft || !revision || !onSave || saving) return;
    setSaving(true);
    setError('');
    try {
      const next = draft.kind === 'ppt'
        ? { ...draft, slides: draft.slides.map(s => ({ ...s, points: s.points.filter(t => t.trim()) })) }
        : draft;
      await onSave(next);
      drafts?.delete(revision);
      setDraft(undefined);
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }
  return <FilePane>
    <div className="fd-head">
      <div className="fd-title-wrap" title={file.filename}>
        <span className="fd-title">{file.filename}</span>
        <span className="fd-sub muted">{formats[file.kind][1]} · {draft ? '正在编辑' : '内容预览'} · {formatBytes(file.size)}</span>
      </div>
      <button className="fd-icon-btn" title="关闭预览" aria-label="关闭预览" onClick={onClose}>✕</button>
    </div>
    <div className="fd-toolbar">
      {draft ? <>
        <button className="fd-act-btn" disabled={saving} onClick={() => {
          setDraft(undefined); setError(''); select(0);
          if (revision) drafts?.delete(revision);
        }}>取消</button>
        <span className="spacer"/>
        <button className="fd-act-btn office-save" disabled={saving} onClick={() => void save()}>{saving ? '保存中…' : '保存修改'}</button>
      </> : <>
        {revision && onSave && <button className="fd-act-btn" onClick={() => change(toDraft(file))}>编辑</button>}
        <CopyButton text={text} label={file.kind === 'excel' ? '复制本表' : '复制全文'} className="fd-copy-btn"/>
        <span className="spacer"/>
        {paged && <select className="office-zoom" aria-label="预览缩放" value={zoom} onChange={e => setZoom(Number(e.target.value))}>
          <option value={100}>适合宽度</option>
          <option value={150}>150%</option>
          <option value={200}>200%</option>
        </select>}
        <Download file={file}/>
      </>}
    </div>
    {error && <div role="alert" className="error office-error">{error}</div>}
    {!draft && file.kind === 'excel' && <div className="office-tabs">{file.sheets.map((s, i) =>
      <button key={i} aria-pressed={i === index} onClick={() => select(i)}>{s.name}</button>)}</div>}
    {!draft && pages > 1 && <div className="office-controls">
      <button disabled={!index} onClick={() => select(index - 1)}>上一页</button>
      <span>{index + 1} / {pages}</span>
      <button disabled={index + 1 >= pages} onClick={() => select(index + 1)}>下一页</button>
    </div>}
    <div className="fd-body" key={draft ? "edit" : "preview"}>
      {draft ? <fieldset className="office-fields" disabled={saving}>
        <OfficeEditor draft={draft} change={change} index={index} select={select}/>
      </fieldset> : paged
        ? <div style={{ width: zoom + '%' }}><PreviewBody file={file} index={index}/></div>
        : <PreviewBody file={file} index={index}/>}
    </div>
  </FilePane>;
}

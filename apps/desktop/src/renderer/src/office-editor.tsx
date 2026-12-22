import type { OfficeInput, Sheet, Slide } from '@kaze/core';

export function columnName(index: number): string {
  return (index >= 26 ? columnName(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + index % 26);
}

// 不自动转换编号、日期及以等号开头的文本。
export function cellValue(s: string) {
  return /^-?(0|[1-9]\d*)(\.\d+)?$/.test(s) && s.replace(/[-.]/g, '').length <= 15 && String(Number(s)) === s ? Number(s) : s;
}

function SheetEditor({ sheets, index, select, change }: {
  sheets: Sheet[]; index: number; select: (i: number) => void; change: (s: Sheet[]) => void;
}) {
  const sheet = sheets[index];
  const update = (patch: Partial<Sheet>) => change(sheets.map((s, i) => i === index ? { ...s, ...patch } : s));
  const width = sheet.rows[0].length;
  const resize = (rows: Sheet['rows']) => update({ rows });
  return <>
    <div className="office-controls">
      <select aria-label="选择工作表" value={index} onChange={e => select(+e.target.value)}>
        {sheets.map((s, i) => <option value={i} key={i}>{s.name || '未命名'}</option>)}
      </select>
      <button disabled={sheets.length >= 12} onClick={() => {
        change([...sheets, { name: '工作表' + (sheets.length + 1), rows: [['列 1', '列 2'], ['', '']] }]);
        select(sheets.length);
      }}>加表</button>
      <button disabled={sheets.length <= 1} onClick={() => {
        if (!window.confirm('删除当前工作表及全部数据？')) return;
        select(Math.max(0, index - 1));
        change(sheets.filter((_, i) => i !== index));
      }}>删表</button>
    </div>
    <label>工作表名称<input value={sheet.name} maxLength={31} onChange={e => update({ name: e.target.value })}/></label>
    <div className="office-controls">
      <button disabled={sheet.rows.length >= 1000} onClick={() => resize([...sheet.rows, Array(width).fill('')])}>加行</button>
      <button disabled={width >= 64} onClick={() => resize(sheet.rows.map(row => [...row, '']))}>加列</button>
      <button disabled={sheet.rows.length <= 1} onClick={() => resize(sheet.rows.slice(0, -1))}>删末行</button>
      <button disabled={width <= 1} onClick={() => resize(sheet.rows.map(row => row.slice(0, -1)))}>删末列</button>
    </div>
    <div className="office-grid"><table><tbody>
      {sheet.rows.map((row, r) => <tr key={r}><th>{r + 1}</th>{row.map((value, c) =>
        <td key={c}><input aria-label={columnName(c) + (r + 1)} value={String(value)}
          onChange={e => resize(sheet.rows.map((values, j) => j === r ? values.map((v, k) => k === c ? cellValue(e.target.value) : v) : values))} /></td>)}</tr>)}
    </tbody></table></div>
  </>;
}

function SlidesEditor({ slides, index, select, change }: {
  slides: Slide[]; index: number; select: (i: number) => void; change: (s: Slide[]) => void;
}) {
  const slide = slides[index];
  const update = (patch: Partial<Slide>) => change(slides.map((s, i) => i === index ? { ...s, ...patch } : s));
  return <>
    <div className="office-controls">
      <select aria-label="选择幻灯片" value={index} onChange={e => select(+e.target.value)}>
        {slides.map((s, i) => <option value={i} key={i}>{i + 1} · {s.title}</option>)}
      </select>
      <button disabled={slides.length >= 40} onClick={() => {
        change([...slides.slice(0, index + 1), { title: '新幻灯片', points: [] }, ...slides.slice(index + 1)]);
        select(index + 1);
      }}>加页</button>
      <button disabled={slides.length === 1} onClick={() => {
        select(Math.max(0, index - 1));
        change(slides.filter((_, i) => i !== index));
      }}>删页</button>
    </div>
    <label>本页标题<input value={slide.title} maxLength={54} onChange={e => update({ title: e.target.value })}/></label>
    <label>每行一个要点，最多 6 条<textarea value={slide.points.join('\n')} rows={10}
      onChange={e => update({ points: e.target.value.split('\n') })}/></label>
  </>;
}

export function OfficeEditor({ draft, change, index, select }: {
  draft: OfficeInput; change: (input: OfficeInput) => void; index: number; select: (i: number) => void;
}) {
  return <div className="office-editor">
    <label>文档标题<input value={draft.title} maxLength={180} onChange={e => change({ ...draft, title: e.target.value })}/></label>
    {draft.kind === 'word' && draft.letterhead && ([
      ['issuer', '发文机关及署名'], ['number', '发文字号'], ['date', '成文日期'],
    ] as const).map(([key, label]) => <label key={key}>{label}
      <input value={draft.letterhead?.[key] ?? ''} maxLength={80}
        onChange={e => change({ ...draft, letterhead: { ...draft.letterhead, [key]: e.target.value } })}/>
    </label>)}
    {draft.kind === 'excel'
      ? <SheetEditor sheets={draft.sheets} index={index} select={select} change={sheets => change({ ...draft, sheets })}/>
      : draft.kind === 'ppt'
        ? <SlidesEditor slides={draft.slides} index={index} select={select} change={slides => change({ ...draft, slides })}/>
        : <label>正文 · 支持 ## 小标题、列表与 Markdown 表格
            <textarea value={draft.content} maxLength={80000} rows={19} onChange={e => change({ ...draft, content: e.target.value })}/>
          </label>}
  </div>;
}

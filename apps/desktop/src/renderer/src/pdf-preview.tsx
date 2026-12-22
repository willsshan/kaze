import { useEffect, useRef, useState } from 'react';
import { getDocument, PDFWorker, type PDFDocumentProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

// 只渲染用户选中的一页，换页和关闭时释放画布任务。直接读取下载的字节，不创建外部链接。
export default function PdfPreview({ data, index }: { data: string; index: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    const port = new Worker(workerUrl, { type: 'module' });
    const worker = PDFWorker.create({ port });
    const task = getDocument({ data: Uint8Array.from(atob(data), c => c.charCodeAt(0)), worker, isEvalSupported: false });
    task.promise.then(pdf => { if (active) setDoc(pdf); }).catch(e => { if (active) setError(String(e)); });
    return () => {
      active = false;
      void task.destroy().finally(() => { worker.destroy(); port.terminate(); });
    };
  }, [data]);
  useEffect(() => {
    if (!doc) return;
    let active = true;
    let cancel: (() => void) | undefined;
    void doc.getPage(index + 1).then(async page => {
      const target = canvas.current;
      if (!active || !target) return;
      const viewport = page.getViewport({ scale: 2 });
      target.width = Math.ceil(viewport.width);
      target.height = Math.ceil(viewport.height);
      const render = page.render({ canvas: target, viewport });
      cancel = () => render.cancel();
      await render.promise;
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; cancel?.(); };
  }, [doc, index]);
  return error ? <div className="fd-empty error">{error}</div> :
    <canvas ref={canvas} className="office-pdf" aria-label={`PDF 第 ${index + 1} 页`} />;
}

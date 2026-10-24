import { useEffect, useState } from 'react';

// 发图片：截图后粘贴、拖进输入框、或用「+」选。发出去之前先缩小压缩（最长边 2000 像素，JPEG），
// 一张一般几百 KB，既省流量又符合各家模型的限制；对话里显示小图，点开看大图。

export type PendingImage = { id: string; url: string; data: string; mimeType: string };

const MAX_SIDE = 2000;
/** 压完还大于这个就再降一点画质（DeepSeek 等限制单张 5 MB 左右） */
const MAX_BYTES = 4_000_000;

/** 读一张图片，缩小并转成 JPEG（带透明的底色填白） */
export async function prepareImage(blob: Blob): Promise<PendingImage> {
  const bitmap = await createImageBitmap(blob).catch(() => {
    throw new Error('这张图片打不开（HEIC 之类的格式先转成 JPG 或 PNG）');
  });
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();
  let out: Blob | null = null;
  for (const q of [0.88, 0.78, 0.65]) {
    out = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/jpeg', q));
    if (out && out.size <= MAX_BYTES) break;
  }
  if (!out) throw new Error('图片处理失败');
  const url = await new Promise<string>((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error('图片读取失败'));
    fr.readAsDataURL(out!);
  });
  return { id: crypto.randomUUID(), url, data: url.slice(url.indexOf(',') + 1), mimeType: 'image/jpeg' };
}

/** base64 的图片文件（「+」选的）转成 Blob */
export function base64Blob(data: string, mimeType: string): Blob {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

/** 还没发出去的图片：切到别的对话再回来还在（关掉 Kaze 就没了，图片太大不存进草稿） */
const pending = new Map<string, PendingImage[]>();
export const loadPendingImages = (sessionId: string) => pending.get(sessionId) ?? [];
export const savePendingImages = (sessionId: string, list: PendingImage[]) => {
  if (list.length) pending.set(sessionId, list);
  else pending.delete(sessionId);
};

/** 输入框上方：待发送的图片小图，可以删、可以点开看 */
export function ImageStrip({ images, onRemove }: { images: PendingImage[]; onRemove: (id: string) => void }) {
  const [view, setView] = useState<string | null>(null);
  if (!images.length) return null;
  return (
    <div className="img-strip">
      {images.map((im) => (
        <div key={im.id} className="img-thumb">
          <button className="img-open" title="点开看大图" onClick={() => setView(im.url)}><img src={im.url} alt="要发送的图片" /></button>
          <button className="img-remove" title="不发这张" aria-label="不发这张图片" onClick={() => onRemove(im.id)}>
            <svg width="10" height="10" viewBox="0 0 12 12" aria-hidden><path d="m3 3 6 6M9 3 3 9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
          </button>
        </div>
      ))}
      {view && <Lightbox url={view} onClose={() => setView(null)} />}
    </div>
  );
}

/** 对话里用户发的图片：一排小图，点开看大图 */
export function MessageImages({ urls, seenBy }: { urls: string[]; seenBy?: string }) {
  const [view, setView] = useState<string | null>(null);
  return (
    <>
      <div className={`msg-images ${urls.length === 1 ? 'one' : ''}`}>
        {urls.map((u, i) => (
          <button key={i} className="msg-image" title="点开看大图" onClick={() => setView(u)}><img src={u} alt={`图片 ${i + 1}`} loading="lazy" /></button>
        ))}
      </div>
      {seenBy && <div className="seen-by muted small" title="现在的模型看不了图，这些图片由另一个能看图的模型看过，把内容和图里的文字转述给它">图片由 {seenBy} 看过</div>}
      {view && <Lightbox url={view} onClose={() => setView(null)} />}
    </>
  );
}

export function Lightbox({ url, onClose }: { url: string; onClose: () => void }) {
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="overlay lightbox" onMouseDown={onClose}>
      <img src={url} alt="大图" />
    </div>
  );
}

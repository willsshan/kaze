// 轻量 Chrome DevTools Protocol (CDP) 客户端：直接使用 Node 22 内置 WebSocket 和 fetch，零第三方依赖。
import { createServer } from 'node:net';

export type CdpTarget = {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
};

export type CdpVersion = {
  Browser: string;
  'Protocol-Version'?: string;
  'User-Agent'?: string;
  webSocketDebuggerUrl?: string;
};

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
};

/** 找一个 127.0.0.1 上的空闲端口，给专用浏览器做 CDP 调试口 */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('无法分配本地调试端口')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function normalizeBase(httpBase: string): string {
  return httpBase.replace(/\/+$/, '');
}

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs = 5_000): Promise<T> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`CDP 接口返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 200)}`);
  return (await res.json()) as T;
}

export function cdpVersion(httpBase: string, timeoutMs = 5_000): Promise<CdpVersion> {
  return fetchJson<CdpVersion>(`${normalizeBase(httpBase)}/json/version`, undefined, timeoutMs);
}

export async function cdpListTargets(httpBase: string, timeoutMs = 5_000): Promise<CdpTarget[]> {
  const list = await fetchJson<CdpTarget[]>(`${normalizeBase(httpBase)}/json/list`, undefined, timeoutMs);
  return list.filter((t) => t.type === 'page');
}

export async function cdpNewTarget(httpBase: string, url = 'about:blank'): Promise<CdpTarget> {
  const base = normalizeBase(httpBase);
  const q = url && url !== 'about:blank' ? `?${encodeURIComponent(url)}` : '';
  // Chrome 111+ 要求 /json/new 用 PUT；老版本接受 GET，这里先试 PUT 再回退 GET
  const res = await fetch(`${base}/json/new${q}`, { method: 'PUT', signal: AbortSignal.timeout(8_000) });
  if (res.ok) return (await res.json()) as CdpTarget;
  return fetchJson<CdpTarget>(`${base}/json/new${q}`, undefined, 8_000);
}

export async function cdpCloseTarget(httpBase: string, targetId: string): Promise<void> {
  await fetch(`${normalizeBase(httpBase)}/json/close/${encodeURIComponent(targetId)}`, { signal: AbortSignal.timeout(5_000) }).catch(() => {});
}

export async function cdpActivateTarget(httpBase: string, targetId: string): Promise<void> {
  await fetch(`${normalizeBase(httpBase)}/json/activate/${encodeURIComponent(targetId)}`, { signal: AbortSignal.timeout(5_000) }).catch(() => {});
}

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string; code?: number }; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.cleanupAbort?.();
        if (msg.error) p.reject(new Error(msg.error.message || `CDP 错误 ${msg.error.code ?? ''}`));
        else p.resolve(msg.result);
      } else if (msg.method) {
        const set = this.listeners.get(msg.method);
        if (set) for (const fn of set) fn(msg.params ?? {});
      }
    });
    const onClose = (reason: string) => {
      if (this.closed) return;
      this.closed = true;
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.cleanupAbort?.();
        p.reject(new Error(reason));
      }
      this.pending.clear();
    };
    ws.addEventListener('close', () => onClose('浏览器连接已断开'));
    ws.addEventListener('error', () => onClose('浏览器连接出错'));
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* 忽略 */ }
        reject(new Error('连接浏览器调试通道超时'));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      }, { once: true });
      ws.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('无法连接到浏览器调试通道'));
      }, { once: true });
    });
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal, timeoutMs = 20_000): Promise<T> {
    if (!this.isOpen) return Promise.reject(new Error('浏览器页面已关闭或连接已断开'));
    if (signal?.aborted) return Promise.reject(new Error('已停止'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanupAbort?.();
        reject(new Error(`浏览器操作超时（${method}）`));
      }, timeoutMs);
      const onAbort = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new Error('已停止'));
      };
      const cleanupAbort = signal ? () => signal.removeEventListener('abort', onAbort) : undefined;
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, cleanupAbort });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupAbort?.();
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  on(method: string, handler: (params: Record<string, unknown>) => void): () => void {
    const set = this.listeners.get(method) ?? new Set();
    set.add(handler);
    this.listeners.set(method, set);
    return () => { set.delete(handler); };
  }

  once(method: string, timeoutMs = 15_000, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let off = () => {};
      const timer = setTimeout(() => {
        off();
        signal?.removeEventListener('abort', onAbort);
        reject(new Error(`等待浏览器事件超时（${method}）`));
      }, timeoutMs);
      const onAbort = () => {
        off();
        clearTimeout(timer);
        reject(new Error('已停止'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      off = this.on(method, (params) => {
        off();
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(params);
      });
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.cleanupAbort?.();
      p.reject(new Error('浏览器连接已关闭'));
    }
    this.pending.clear();
    try { this.ws.close(); } catch { /* 忽略 */ }
  }
}

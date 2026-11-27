import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listWorkspaceTree, previewWorkspaceFile } from '../src/workspace/preview.ts';
import { Store } from '../src/store.ts';
import { createApp } from '../src/server.ts';

const dirs: string[] = [];

function makeTempDir(prefix = 'kaze-preview-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('工作区文件树浏览与直接预览（preview.ts & HTTP 路由）', () => {
  it('按目录优先排序返回文件树，自动过滤 .gitignore 与 node_modules', () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(dir, 'ignored.log'), 'secret\n');
    writeFileSync(join(dir, 'README.md'), '# Hello\n');
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'index.ts'), 'export const a = 1;\n');
    mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'pkg', 'x.js'), 'module.exports = 1;\n');

    const root = listWorkspaceTree(dir);
    expect(root.entries.map((e) => `${e.isDir ? 'D:' : 'F:'}${e.name}`)).toEqual(['D:src', 'F:.gitignore', 'F:README.md']);

    const sub = listWorkspaceTree(dir, 'src');
    expect(sub.entries.map((e) => e.path)).toEqual(['src/index.ts']);
  });

  it('支持文本行号区间高亮、图片 dataUrl、二进制安全降级，并拦截敏感路径', async () => {
    const dir = makeTempDir();
    const secretDir = join(dir, 'vault-secret');
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(secretDir, 'key.txt'), 'TOP_SECRET');
    writeFileSync(join(dir, 'demo.ts'), 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    // 1x1 透明 PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
      'base64',
    );
    writeFileSync(join(dir, 'pixel.png'), pngBytes);
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));

    const txt = await previewWorkspaceFile(dir, 'demo.ts:2-3', [secretDir]);
    expect(txt.kind).toBe('text');
    if (txt.kind === 'text') {
      expect(txt.highlightStart).toBe(2);
      expect(txt.highlightEnd).toBe(3);
      expect(txt.totalLines).toBe(4);
    }

    const img = await previewWorkspaceFile(dir, 'pixel.png', [secretDir]);
    expect(img.kind).toBe('image');
    if (img.kind === 'image') {
      expect(img.mimeType).toBe('image/png');
      expect(img.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    }

    const bin = await previewWorkspaceFile(dir, 'bin.dat', [secretDir]);
    expect(bin.kind).toBe('binary');

    await expect(previewWorkspaceFile(dir, 'vault-secret/key.txt', [secretDir])).rejects.toThrow(/不能访问/);

    // HTTP 路由验证
    const store = new Store(join(dir, 't.db'));
    const sess = store.createSession('kaze', '预览测试', dir);
    const app = createApp({
      token: 'tok',
      store,
      runtime: {} as never,
      groupChat: { groupOf: () => undefined } as never,
      agents: { resolve: () => ({ id: 'kaze' }) } as never,
    } as never);
    const auth = { authorization: 'Bearer tok' };

    const rTree = await app.request(`/sessions/${sess.id}/tree`, { headers: auth });
    expect(rTree.status).toBe(200);
    expect(((await rTree.json()) as { entries: { name: string }[] }).entries.some((e) => e.name === 'demo.ts')).toBe(true);

    const rFile = await app.request(`/sessions/${sess.id}/file?path=${encodeURIComponent('demo.ts#L1-L2')}`, { headers: auth });
    expect(rFile.status).toBe(200);
    const body = (await rFile.json()) as { kind: string; highlightStart?: number; highlightEnd?: number };
    expect(body.kind).toBe('text');
    expect(body.highlightStart).toBe(1);
    expect(body.highlightEnd).toBe(2);

    // Markdown 链接传入 URL 百分号编码的中文/空格路径也能正常预览并保留行号高亮
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', '工单通知 WebSocket对接文档.md'), '# 标题\n第二行\n第三行\n');
    const encodedRel = 'docs/' + encodeURIComponent('工单通知 WebSocket对接文档.md');
    const cjkPreview = await previewWorkspaceFile(dir, `${encodedRel}#L2-L3`, [secretDir]);
    expect(cjkPreview.kind).toBe('text');
    if (cjkPreview.kind === 'text') {
      expect(cjkPreview.path).toBe('docs/工单通知 WebSocket对接文档.md');
      expect(cjkPreview.highlightStart).toBe(2);
      expect(cjkPreview.highlightEnd).toBe(3);
    }
    const rEncoded = await app.request(`/sessions/${sess.id}/file?path=${encodeURIComponent(encodedRel)}`, { headers: auth });
    expect(rEncoded.status).toBe(200);
    const encodedBody = (await rEncoded.json()) as { kind: string; path: string };
    expect(encodedBody.kind).toBe('text');
    expect(encodedBody.path).toBe('docs/工单通知 WebSocket对接文档.md');
    store.db.close();
  });
});

import { Vault } from '../src/vault/vault.ts';
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listWorkspaceTree, previewWorkspaceFile } from '../src/workspace/preview.ts';
import { createWord } from '../src/workspace/word.ts';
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
  it('会话可分别预览项目外两份中文名的 Word 文件，路径不存在时返回错误', async () => {
    const desktop = makeTempDir();
    const store = new Store(':memory:');
    try {
      const session = store.createSession('kaze', '文件在哪', makeTempDir());
      const app = createApp({ token: 'tok', store } as never);
      const preview = (path: string) => app.request('/sessions/' + session.id + '/file?path=' + encodeURIComponent(path), {
        headers: { authorization: 'Bearer tok' },
      });
      for (const suffix of ['', '（邮件版）']) {
        const text = suffix ? '请回复本邮件审批。' : '请在工单中审批。';
        const file = createWord('doc', '服务器部署审批流程' + suffix, text);
        const path = join(desktop, file.filename);
        writeFileSync(path, Buffer.from(file.base64, 'base64'));
        const result = await preview(path.replaceAll('\\', '/'));
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ kind: 'document', content: expect.stringContaining(text) });
      }
      const missing = await preview(join(desktop, '不存在.docx'));
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({ error: expect.stringContaining('文件不存在') });
    } finally {
      store.db.close();
    }
  });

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

it('对话里的 Inbox 草稿按笔记库预览，文件树中的同名文件仍按项目预览', async () => {
  const dir = makeTempDir();
  const vault = Vault.init(join(dir, 'notes'));
  const project = join(dir, 'project');
  const path = 'Kaze/Inbox/后端开发规范-代码库总结-20261215.md';
  mkdirSync(join(project, 'Kaze/Inbox'), { recursive: true });
  writeFileSync(join(vault.root, path), '# 草稿');
  writeFileSync(join(project, path), '# 项目');
  const store = new Store(':memory:');
  try {
    const app = createApp({ token: 'tok', store, notes: { vault } } as never);
    const request = (id: string, file: string, source = 'markdown') =>
      app.request(`/sessions/${id}/file?${new URLSearchParams({ path: file, source })}`, { headers: { authorization: 'Bearer tok' } });
    const chat = store.createSession('kaze', '普通对话');
    const work = store.createSession('kaze', '项目对话', project);
    for (const id of [chat.id, work.id]) {
      expect(await (await request(id, path)).json()).toMatchObject({ kind: 'text', path, content: '# 草稿' });
    }
    expect(await (await request(work.id, path, '')).json()).toMatchObject({ content: '# 项目' });
    expect((await request(chat.id, 'Kaze/Inbox/../secret.md')).status).toBe(400);
  } finally { store.db.close(); }
});

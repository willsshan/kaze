import { describe, expect, it, vi } from 'vitest';
import { strFromU8, unzipSync } from 'fflate';
import { createTurn } from '../src/agent/turn-context.ts';
import { docxText } from '../src/workspace/documents.ts';
import { createWord } from '../src/workspace/word.ts';
import { call, fixture, pick, ssh } from './runtime-fixture.ts';

const server = '生成一个word，主题为服务器配置清单，200字';
const equipment = '生成 Word，主题为设备配置清单';
const content = '## 示例\n| 设备 | 数量 |\n| --- | ---: |\n| 交换机 | 2 |\n\n- A & B <测试>';
const make = (title: string) => call('create_word', { title, content });
const html = call('render_html', { title: '预览', html: '<b>测试</b>' });

describe('Word 附件', () => {
  it('原生文档可回读标题、段落、表格与列表，不解析用户传入的 XML', () => {
    const file = createWord('id', '设备配置清单.docx', content);
    const bytes = Buffer.from(file.base64, 'base64');
    expect(bytes.length).toBe(file.size);
    const parts = unzipSync(bytes);
    expect(strFromU8(parts['[Content_Types].xml'])).toContain('wordprocessingml.document.main+xml');
    expect(strFromU8(parts['_rels/.rels'])).toContain('Target="word/document.xml"');
    expect(strFromU8(parts['word/document.xml'])).toContain('A &amp; B &lt;测试&gt;');
    expect(docxText(bytes)).toBe('设备配置清单\n示例\n\n| 设备 | 数量 |\n| --- | --- |\n| 交换机 | 2 |\n\n• A & B <测试>');
    expect(file.filename).toBe('设备配置清单.docx');
    expect(file.blocks[1]).toEqual({ kind: 'table', rows: [['设备', '数量'], ['交换机', '2']] });
  });
  it('路径、保留名和异常输入', () => {
    expect(createWord('id', '../a\\b:*?', content).filename).not.toMatch(/[\\/:*?]/);
    expect(createWord('id', 'CON.docx', content).filename).toBe('_CON.docx');
    expect(() => createWord('id', '标题', '  ')).toThrow();
    expect(() => createWord('id', '标题', 'x'.repeat(80001))).toThrow();
    expect(() => createWord('id', '标题', '|a|b|\n|---|---|\n|a|')).toThrow(/列数/);
  });

  it.each([undefined, 'A'])('连续两轮无需搜索，绑定服务器 %s 也不读取清单，重开会话可取回附件', async bound => {
    const f = fixture(bound, null, true);
    for (const [prompt, title] of [[server, '服务器配置清单'], [equipment, '设备配置清单']]) {
      const first = await f.chat(prompt, make(title));
      expect(first.tools).toContain('create_word');
      expect(first.tools.filter(n => n !== 'ask_user')).toEqual(['create_word']);
      expect(first.prompt).not.toContain('.invalid');
      expect(JSON.stringify(f.requests.at(-1)!.messages)).not.toContain('UEsDB');
    }
    f.runtime.invalidate();
    const files = f.runtime.displayMessages(f.session.id).flatMap(m => m.activity ?? []).filter(a => a.kind === 'word');
    expect(files.map(a => a.filename)).toEqual(['服务器配置清单.docx', '设备配置清单.docx']);
    for (const file of files) expect(docxText(Buffer.from(file.base64, 'base64'))).toContain(file.title);
    expect(f.hits).toEqual([]);
    expect(f.approval).not.toHaveBeenCalled();
  });

  it.each([server, '写一篇数据库配置清单模板', '生成 Word，标题：如何查询服务器日志', '创建 Word，主题为 Git push 操作指南'])('写作主题不确定资源范围 %s', text => {
    const directory = vi.fn(() => []);
    const turn = createTurn(text, { servers: { directory } as never, databases: { directory } as never });
    expect(turn.answerOnly).toBe(false);
    expect(turn.scope.requested).toBe(false);
    expect(turn.gitPush).toBe(false);
    expect(directory).not.toHaveBeenCalled();
  });

  it.each(['把服务器配置清单写成 Word', '做份 Word 服务器清单示例', '给我创建数据库配置清单.docx'])('直接创建 %s', async text => {
    const f = fixture();
    const req = await f.chat(text);
    expect(req.tools).toContain('create_word');
    expect(req.tools).not.toContain('list_resources');
  });

  it('保留脚本开发、根据本地材料写作的权限', async () => {
    const f = fixture();
    expect((await f.chat('写一个生成 Word 文档的脚本')).tools).not.toContain('create_word');
    const code = await f.chat('在项目中写一个生成 Word 文档的脚本');
    expect(code.tools).toContain('write_file');
    expect(code.tools).not.toContain('create_word');
    const report = await f.chat('根据本地 README.md 生成一份 Word 报告');
    expect(report.tools).toContain('read_file');
    expect(report.tools).toContain('create_word');
  });

  it('真实清单查询、用户点选和咨询保留原有边界', async () => {
    const f = fixture();
    const list = await f.chat('列出已保存的服务器清单并生成 Word');
    expect(list.tools).toContain('list_resources');
    expect(list.tools).toContain('create_word');
    expect(list.tools).not.toContain('server_run');
    const missing = await f.chat('检查服务器日志并生成 Word 报告');
    expect(missing.tools).not.toContain('create_word');
    expect(missing.prompt).toContain('没有找到明确可用的目标');
    await f.chat('检查服务器日志并生成 Word 报告' + pick('A'), ssh('A'), ssh('B'));
    expect(f.hits).toEqual(['A']);
    expect((await f.chat('如何生成 Word？')).tools).toEqual([]);
    f.store.setSessionMode(f.session.id, 'plan');
    expect((await f.chat(equipment)).tools).not.toContain('create_word');
  });

  it('旧卡片调用不会冒充 Word，下一步可按提示改用附件', async () => {
    const f = fixture();
    f.replies.push([html], [make('设备配置清单')]);
    await f.chat(equipment);
    expect(f.events).toContainEqual(expect.objectContaining({ name: 'render_html', status: 'failed', detail: expect.stringContaining('create_word') }));
    expect(f.events).toContainEqual(expect.objectContaining({ name: 'create_word', status: 'done' }));
  });
});

describe('跨轮和延迟加载', () => {
  it('已授权但未声明的工具自动排到下一次推理；成功后仅在新范围允许时复用', async () => {
    const f = fixture();
    f.replies.push([html], [html]);
    const first = await f.chat('画一个交互图表');
    expect(first.tools).not.toContain('render_html');
    expect(f.requests[1].tools).toContain('render_html');
    expect(f.events).toContainEqual(expect.objectContaining({ name: 'render_html', status: 'failed', detail: expect.stringContaining('尚未加载') }));
    expect(f.events).toContainEqual(expect.objectContaining({ name: 'render_html', status: 'done' }));
    expect((await f.chat('再画一个图表', html)).tools).toContain('render_html');
    expect((await f.chat(equipment)).tools).not.toContain('render_html');
    expect((await f.chat('Docker 日志命令怎么写')).tools).toEqual([]);
  });
  it('未直接点名格式的任务也可按关键词搜到附件工具', async () => {
    const f = fixture();
    f.replies.push([call('tool_search', { query: '生成 Word 文档 docx' })], [make('设备配置清单')]);
    await f.chat('做一份设备清单');
    expect(f.requests[1].tools).toContain('create_word');
    expect(f.events).toContainEqual(expect.objectContaining({ name: 'create_word', status: 'done' }));
  });
});

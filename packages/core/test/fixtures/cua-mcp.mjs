// 测试用的最小 DSH cua-mcp 服务：screenshot（只读，带图片）、click、type_text、boom（报错）
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'cua', version: '1.0.0' });
server.registerTool('screenshot', {
  description: '截取当前屏幕',
  annotations: { readOnlyHint: true },
  inputSchema: {},
}, async () => ({
  content: [
    { type: 'text', text: '当前屏幕 800x600' },
    { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
  ],
}));
server.registerTool('click', {
  description: '点击屏幕坐标',
  inputSchema: { x: z.number(), y: z.number() },
}, async ({ x, y }) => ({
  content: [{ type: 'text', text: `clicked ${x},${y}` }],
}));
server.registerTool('type_text', {
  description: '在光标处输入文字',
  inputSchema: { text: z.string() },
}, async ({ text }) => ({
  content: [{ type: 'text', text: `typed ${text}` }],
}));
server.registerTool('boom', { description: '总是失败', inputSchema: {} }, async () => ({
  content: [{ type: 'text', text: '坏了' }],
  isError: true,
}));
await server.connect(new StdioServerTransport());

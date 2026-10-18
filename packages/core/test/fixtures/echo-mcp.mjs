// 测试用的最小 MCP 服务：一个 add 工具、一个总是报错的 boom 工具
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const server = new McpServer({ name: 'echo', version: '1.0.0' });
server.registerTool('add', { description: '两数相加', inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => ({
  content: [{ type: 'text', text: `和是 ${a + b}` }],
}));
server.registerTool('boom', { description: '总是失败', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: '坏了' }], isError: true }));
await server.connect(new StdioServerTransport());

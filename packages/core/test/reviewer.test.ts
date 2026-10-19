import { describe, expect, it } from 'vitest';
import type { ModelGateway } from '../src/llm/gateway.ts';
import { reviewCommand } from '../src/agent/reviewer.ts';

/** 假的小模型：固定回一段话，记下收到的内容 */
function fakeGateway(reply: string, stopReason = 'stop') {
  const seen: string[] = [];
  const gateway = {
    resolve: () => ({ provider: 'fake', id: 'small' }),
    apiKey: () => 'k',
    record: () => {},
    models: {
      completeSimple: async (_m: unknown, ctx: { messages: { content: string }[] }) => {
        seen.push(ctx.messages[0].content);
        return { content: [{ type: 'text', text: reply }], stopReason, errorMessage: stopReason === 'error' ? '网络错误' : undefined };
      },
    },
  } as unknown as ModelGateway;
  return { gateway, seen };
}

const input = { command: 'npm install', cwd: '~/code/app', reason: '装依赖', os: 'macOS', userText: '帮我把这个项目跑起来' };

describe('替我审批：小模型判断', () => {
  it('明确说可以才放行，带上理由；用户的原话和命令都给到模型', async () => {
    const { gateway, seen } = fakeGateway('```json\n{"allow": true, "why": "安装项目依赖"}\n```');
    expect(await reviewCommand(gateway, input, 's')).toEqual({ allow: true, why: '安装项目依赖' });
    expect(seen[0]).toContain('帮我把这个项目跑起来');
    expect(seen[0]).toContain('npm install');
  });

  it('说不行、回答看不懂，都不放行；出错抛出（交给用户）', async () => {
    expect((await reviewCommand(fakeGateway('{"allow": false, "why": "会删除文件"}').gateway, input, 's')).allow).toBe(false);
    expect((await reviewCommand(fakeGateway('可以执行').gateway, input, 's')).allow).toBe(false);
    expect((await reviewCommand(fakeGateway('{"allow": "true"}').gateway, input, 's')).allow).toBe(false);
    await expect(reviewCommand(fakeGateway('', 'error').gateway, input, 's')).rejects.toThrow();
  });
});

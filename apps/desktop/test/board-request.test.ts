import { expect, it } from 'vitest';
import { clearRequest, getLive, retainLive, updateLive } from '../src/renderer/src/live.ts';

it('迟到的审批回执不清除下一条请求或其他会话的提问', () => {
  const release = retainLive('topic');
  const first = {type:'approval',kind:'fetch_url',id:'a',host:'example.org',url:'https://example.org',path:'fetch:example.org',why:'测试'} as const;
  const next = {...first,id:'b'};
  const question = {type:'question' as const,id:'q',questions:[]};
  updateLive('topic',{approval:next,question});
  clearRequest('topic',first);
  expect(getLive('topic').approval).toBe(next);
  clearRequest('other',next);
  expect(getLive('topic').approval).toBe(next);
  clearRequest('topic',next);
  expect(getLive('topic').approval).toBeNull();
  expect(getLive('topic').question).toBe(question);
  clearRequest('topic',question);
  expect(getLive('topic').question).toBeNull();
  release();
});

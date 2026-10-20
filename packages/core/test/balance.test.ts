import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchBalance } from '../src/llm/balance.ts';

const reply = (status: number, body: unknown) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(body), { status }));

describe('账户余额', () => {
  afterEach(() => vi.restoreAllMocks());

  it('DeepSeek：总额、赠送、充值，余额不足时 available 为 false', async () => {
    const f = reply(200, { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }] });
    expect(await fetchBalance('deepseek', 'sk-x')).toMatchObject({ providerName: 'DeepSeek', currency: 'CNY', total: 110, granted: 10, toppedUp: 100, available: true });
    expect(f.mock.calls[0][0]).toBe('https://api.deepseek.com/user/balance');
    expect((f.mock.calls[0][1]!.headers as Record<string, string>).Authorization).toBe('Bearer sk-x');
    reply(200, { is_available: false, balance_infos: [{ currency: 'CNY', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' }] });
    expect(await fetchBalance('deepseek', 'sk-x')).toMatchObject({ total: 0, available: false });
  });

  it('Kimi：可用余额 = 代金券 + 现金', async () => {
    reply(200, { code: 0, data: { available_balance: 49.5, voucher_balance: 46.5, cash_balance: 3 }, status: true });
    expect(await fetchBalance('moonshotai-cn', 'sk-x')).toMatchObject({ providerName: 'Kimi', total: 49.5, granted: 46.5, toppedUp: 3, available: true });
  });

  it('Key 无效、网络不通、不支持的服务商都给出看得懂的原因', async () => {
    reply(401, { error: 'bad' });
    await expect(fetchBalance('deepseek', 'sk-x')).rejects.toThrow('Key 无效或已过期');
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'));
    await expect(fetchBalance('deepseek', 'sk-x')).rejects.toThrow('连不上');
    await expect(fetchBalance('openai', 'sk-x')).rejects.toThrow('不支持');
  });
});

// 账户余额：支持查询的服务商（DeepSeek、Kimi）用 Key 查一下还剩多少钱，显示在用量页。
// 只读查询，不花钱；查不到（网络、Key 失效）就显示原因，不影响别的功能。

export type Balance = {
  provider: string;
  providerName: string;
  currency: string;
  /** 总余额 = 赠送 + 充值 */
  total: number;
  granted: number | null;
  toppedUp: number | null;
  /** 余额够不够继续调用（DeepSeek 直接告诉我们） */
  available: boolean;
  /** 去哪里充值 */
  topUpUrl: string;
};

type Source = { name: string; url: string; topUpUrl: string; parse: (body: any) => Omit<Balance, 'provider' | 'providerName' | 'topUpUrl'> };

const num = (v: unknown) => (typeof v === 'number' ? v : Number.parseFloat(String(v ?? '')) || 0);

export const BALANCE_SOURCES: Record<string, Source> = {
  // https://api-docs.deepseek.com/zh-cn/api/get-user-balance
  deepseek: {
    name: 'DeepSeek', url: 'https://api.deepseek.com/user/balance', topUpUrl: 'https://platform.deepseek.com/top_up',
    parse: (b) => {
      const infos = (b?.balance_infos ?? []) as Record<string, unknown>[];
      const info = infos.find((i) => i.currency === 'CNY') ?? infos[0];
      if (!info) throw new Error('DeepSeek 没有返回余额');
      return {
        currency: String(info.currency ?? 'CNY'), total: num(info.total_balance),
        granted: num(info.granted_balance), toppedUp: num(info.topped_up_balance), available: b.is_available !== false,
      };
    },
  },
  // https://platform.moonshot.cn/docs/api/misc#查询余额
  'moonshotai-cn': {
    name: 'Kimi', url: 'https://api.moonshot.cn/v1/users/me/balance', topUpUrl: 'https://platform.moonshot.cn/console/pay',
    parse: (b) => {
      const d = b?.data;
      if (!d) throw new Error('Kimi 没有返回余额');
      const total = num(d.available_balance);
      return { currency: 'CNY', total, granted: num(d.voucher_balance), toppedUp: num(d.cash_balance), available: total > 0 };
    },
  },
};

export async function fetchBalance(provider: string, key: string, signal?: AbortSignal): Promise<Balance> {
  const src = BALANCE_SOURCES[provider];
  if (!src) throw new Error('这家服务商不支持查询余额');
  let res: Response;
  try {
    res = await fetch(src.url, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: signal ?? AbortSignal.timeout(10_000) });
  } catch {
    throw new Error('连不上，检查一下网络');
  }
  if (res.status === 401 || res.status === 403) throw new Error('Key 无效或已过期');
  if (!res.ok) throw new Error(`查询失败（${res.status}）`);
  return { provider, providerName: src.name, topUpUrl: src.topUpUrl, ...src.parse(await res.json()) };
}

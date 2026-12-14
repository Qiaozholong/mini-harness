/**
 * Token 与费用统计。
 *
 * 单价来源：DeepSeek 官方「模型 & 价格」页（2026 版），单位：元 / 百万 tokens。
 *   deepseek-flash  ：缓存命中 0.02(空闲)/0.04(高峰)、未命中 1/2、输出 4/8
 *   deepseek-v4-pro ：缓存命中 0.15/0.30、未命中 4.5/9.0、输出 13.5/27.0
 * 高峰时段：北京时间 周一至周五 9:00–12:00 与 14:00–18:00；其余时段（含周末）半价。
 *
 * 三个必须说清的边界：
 *   1. 法定节假日也算空闲时段，但节假日表不在本代码里 —— 需要就传 `holidays: ['2026-10-01']`。
 *   2. 未知模型按 flash 价估算，并在结果里标 `assumedPricing: true`，不假装知道。
 *   3. 金额是「按官方刊例价估算」，不含赠送余额、折扣、Search/Fetch 等按次计费项。
 */
export const PRICING_UNIT = 1_000_000;
export const PRICING_CURRENCY = 'CNY';
export const PRICING_SOURCE = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';

export const PRICING_TABLE = {
  'deepseek-flash': {
    aliases: ['deepseek-chat', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'],
    peak: { cacheHit: 0.04, cacheMiss: 2, output: 8 },
    offPeak: { cacheHit: 0.02, cacheMiss: 1, output: 4 },
  },
  'deepseek-v4-pro': {
    aliases: ['deepseek-pro', 'deepseek-reasoner'],
    peak: { cacheHit: 0.3, cacheMiss: 9, output: 27 },
    offPeak: { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 },
  },
};

const num = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const round = (value, digits = 6) => Number(value.toFixed(digits));

/** 北京时间（UTC+8）的年月日与时刻 */
export function beijingParts(at = new Date()) {
  const shifted = new Date(new Date(at).getTime() + 8 * 3600 * 1000);
  return {
    date: shifted.toISOString().slice(0, 10),
    weekday: shifted.getUTCDay(), // 0=周日
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

/** 是否属于高峰时段（工作日 9–12、14–18，北京时间；节假日需自行传入） */
export function isPeakHour(at = new Date(), { holidays = [] } = {}) {
  const { date, weekday, hour } = beijingParts(at);
  if (weekday === 0 || weekday === 6) return false;
  if (Array.isArray(holidays) && holidays.includes(date)) return false;
  return (hour >= 9 && hour < 12) || (hour >= 14 && hour < 18);
}

/** 解析某个模型的单价（含未知模型的兜底与标记） */
export function resolvePricing(model, { at = new Date(), tier, pricing, holidays = [] } = {}) {
  const name = String(model ?? 'unknown');
  const table = { ...PRICING_TABLE, ...(pricing ?? {}) };

  let entry = table[name];
  if (!entry) {
    entry = Object.entries(table).find(([, value]) => (value.aliases ?? []).includes(name))?.[1];
  }
  const assumedPricing = !entry;
  if (!entry) entry = table['deepseek-flash'];

  const resolvedTier = tier === 'peak' || tier === 'offPeak' ? tier : isPeakHour(at, { holidays }) ? 'peak' : 'offPeak';
  const rates = entry[resolvedTier] ?? entry.peak;

  return {
    model: name,
    canonicalModel: Object.keys(table).find((key) => table[key] === entry) ?? name,
    tier: resolvedTier,
    assumedPricing,
    unit: PRICING_UNIT,
    currency: PRICING_CURRENCY,
    rates: { cacheHit: num(rates.cacheHit), cacheMiss: num(rates.cacheMiss), output: num(rates.output) },
  };
}

/**
 * 计算一次（或累计）用量的费用。
 * usage 接受两种写法：API 原始字段（prompt_tokens/completion_tokens/prompt_cache_hit_tokens）
 * 或 harness 内部字段（prompt/completion/cached）。
 */
export function computeUsageCost({ usage = {}, model, at = new Date(), tier, pricing, holidays = [] } = {}) {
  const resolved = resolvePricing(model, { at, tier, pricing, holidays });

  const promptTokens = num(usage.prompt_tokens ?? usage.prompt);
  const completionTokens = num(usage.completion_tokens ?? usage.completion);
  const rawCached = num(usage.prompt_cache_hit_tokens ?? usage.cached);
  const cacheHitTokens = Math.min(rawCached, promptTokens);
  const cacheMissTokens = Math.max(0, promptTokens - cacheHitTokens);

  const cost =
    (cacheHitTokens * resolved.rates.cacheHit + cacheMissTokens * resolved.rates.cacheMiss + completionTokens * resolved.rates.output) /
    PRICING_UNIT;

  return {
    model: resolved.model,
    canonicalModel: resolved.canonicalModel,
    tier: resolved.tier,
    assumedPricing: resolved.assumedPricing,
    currency: resolved.currency,
    unit: resolved.unit,
    rates: resolved.rates,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cacheHitTokens,
    cacheMissTokens,
    cacheHitRate: promptTokens ? round(cacheHitTokens / promptTokens, 4) : 0,
    cost: round(cost),
  };
}

/** 把多个模型的费用汇总成一份报告 */
export function summarizeCost(entries = [], options = {}) {
  const models = entries.map(({ recorded, ...entry }) => {
    const item = { ...computeUsageCost({ ...options, ...entry }), calls: num(entry.calls) };
    if (recorded?.billedMicros != null) {
      item.cost = recorded.billedMicros / 1e6;
      item.tier = recorded.billedTier;
      item.rates = recorded.billedRates ? JSON.parse(recorded.billedRates) : null;
      item.assumedPricing = Boolean(recorded.assumedPricing);
    }
    return item;
  });
  const tiers = new Set(models.map(item => item.tier));
  const fallback = entries.some(entry => entry.recorded && entry.recorded.billedMicros == null);
  const totals = models.reduce(
    (acc, current) => ({
      calls: acc.calls + num(current.calls),
      promptTokens: acc.promptTokens + current.promptTokens,
      completionTokens: acc.completionTokens + current.completionTokens,
      totalTokens: acc.totalTokens + current.totalTokens,
      cacheHitTokens: acc.cacheHitTokens + current.cacheHitTokens,
      cacheMissTokens: acc.cacheMissTokens + current.cacheMissTokens,
      cost: acc.cost + current.cost,
    }),
    { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, cost: 0 },
  );

  return {
    currency: PRICING_CURRENCY,
    tier: tiers.size > 1 ? 'mixed' : (models[0]?.tier ?? resolvePricing('deepseek-flash', options).tier),
    pricingSource: PRICING_SOURCE,
    models,
    totals: {
      ...totals,
      cost: round(totals.cost),
      cacheHitRate: totals.promptTokens ? round(totals.cacheHitTokens / totals.promptTokens, 4) : 0,
    },
    notes: [
      fallback ? '旧快照缺少历史费用，受影响的模型按查询时费率重算' : null,
      '金额按官方刊例价估算，不含赠送余额、折扣与 Search/Fetch 等按次计费项',
      '法定节假日按空闲时段计，但节假日表需调用方传入 holidays',
      models.some((item) => item.assumedPricing) ? '存在未登记单价的模型，已按 deepseek-flash 估算并标记 assumedPricing' : null,
    ].filter(Boolean),
  };
}

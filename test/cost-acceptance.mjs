/**
 * Token 与费用统计验收。
 *
 *   node test/cost-acceptance.mjs
 *
 * 离线，不需要 API Key（用的是注入的假 usage）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from '../src/sdk.mjs';
import { computeUsageCost, isPeakHour, PRICING_TABLE, resolvePricing } from '../src/cost.mjs';

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-cost-'));

const usage = (prompt, completion, cached = 0) => ({
  prompt_tokens: prompt,
  completion_tokens: completion,
  total_tokens: prompt + completion,
  prompt_cache_hit_tokens: cached,
});

/** 假 transport：按剧本返回固定 usage */
async function build({ name, usageList, pricing }) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  let index = 0;
  const harness = await createHarness({
    root,
    silent: true,
    disableBuiltins: true,
    tools: [],
    pricing,
    transport: async () => {
      const current = usageList[Math.min(index, usageList.length - 1)];
      index += 1;
      return { message: { role: 'assistant', content: 'ok' }, usage: current };
    },
  });
  return harness;
}

try {
  // ---------- ① 缓存命中率与未命中拆分 ----------
  await check('① 缓存命中率 = 命中 / 输入，未命中 = 输入 − 命中', () => {
    const entry = computeUsageCost({
      usage: usage(1000, 200, 600),
      model: 'deepseek-flash',
      tier: 'offPeak',
    });
    assert.equal(entry.promptTokens, 1000);
    assert.equal(entry.completionTokens, 200);
    assert.equal(entry.cacheHitTokens, 600);
    assert.equal(entry.cacheMissTokens, 400);
    assert.equal(entry.cacheHitRate, 0.6);
    return `hit 600 / miss 400 / 命中率 ${entry.cacheHitRate}`;
  });

  // ---------- ② 金额按官方刊例价算对 ----------
  await check('② 空闲时段 flash 单价：0.02 / 1 / 4 元每百万 tokens', () => {
    // 600×0.02 + 400×1 + 200×4 = 12 + 400 + 800 = 1212 (单位：元 ×1e-6)
    const entry = computeUsageCost({ usage: usage(1000, 200, 600), model: 'deepseek-flash', tier: 'offPeak' });
    assert.equal(entry.cost, 0.001212);
    assert.equal(entry.currency, 'CNY');
    assert.equal(entry.assumedPricing, false);
    return `¥${entry.cost}（命中 12 + 未命中 400 + 输出 800 微分）`;
  });

  // ---------- ③ 高峰时段单价翻倍 ----------
  await check('③ 高峰时段同一用量费用翻倍', () => {
    const off = computeUsageCost({ usage: usage(1000, 200, 600), model: 'deepseek-flash', tier: 'offPeak' });
    const peak = computeUsageCost({ usage: usage(1000, 200, 600), model: 'deepseek-flash', tier: 'peak' });
    assert.equal(peak.cost, off.cost * 2);
    return `空闲 ¥${off.cost} → 高峰 ¥${peak.cost}`;
  });

  // ---------- ④ 峰谷时段判定按北京时间 ----------
  await check('④ 峰谷判定：工作日 9–12 / 14–18 为高峰，周末全天空闲', () => {
    // 2026-12-11 是周五；北京时间 10:00 = UTC 02:00
    assert.equal(isPeakHour(new Date('2026-12-11T02:00:00Z')), true, '周五 10:00 应为高峰');
    assert.equal(isPeakHour(new Date('2026-12-11T04:00:00Z')), false, '周五 12:30 应为空闲');
    assert.equal(isPeakHour(new Date('2026-12-11T06:00:00Z')), true, '周五 14:00 应为高峰');
    // 2026-12-12 是周六
    assert.equal(isPeakHour(new Date('2026-12-12T02:00:00Z')), false, '周六应为空闲');
    // 节假日表可覆盖
    assert.equal(isPeakHour(new Date('2026-12-11T02:00:00Z'), { holidays: ['2026-12-11'] }), false, '节假日应为空闲');
    return '周五三档 + 周六 + 节假日覆盖';
  });

  // ---------- ⑤ 不同模型不同价 + 未知模型标记 ----------
  await check('⑤ 多模型分别计价，未知模型标 assumedPricing', () => {
    const flash = computeUsageCost({ usage: usage(1_000_000, 0, 0), model: 'deepseek-chat', tier: 'offPeak' });
    const pro = computeUsageCost({ usage: usage(1_000_000, 0, 0), model: 'deepseek-v4-pro', tier: 'offPeak' });
    assert.equal(flash.canonicalModel, 'deepseek-flash', '别名应归一到 deepseek-flash');
    assert.equal(flash.cost, 1, 'flash 未命中 1 元/百万');
    assert.equal(pro.cost, 4.5, 'pro 未命中 4.5 元/百万');

    const unknown = computeUsageCost({ usage: usage(1_000_000, 0, 0), model: 'some-other-model', tier: 'offPeak' });
    assert.equal(unknown.assumedPricing, true, '未知模型应标记');
    assert.equal(unknown.cost, 1, '兜底按 flash 计');
    return `flash ¥1 / pro ¥4.5 / 未知兜底 ¥1（已标记）`;
  });

  // ---------- ⑥ harness.cost() 汇总与逐 run 相加一致 ----------
  await check('⑥ harness.cost() 与逐 run 的 cost 之和一致', async () => {
    const harness = await build({
      name: 'harness-cost',
      usageList: [usage(1000, 100, 500), usage(2000, 200, 1500), usage(500, 50, 0)],
    });
    const run1 = await harness.run('第一次');
    const run2 = await harness.run('第二次');
    const run3 = await harness.run('第三次');

    const report = harness.cost();
    assert.equal(report.currency, 'CNY');
    assert.equal(report.models.length, 1, '只应有一个模型');
    const model = report.models[0];
    assert.equal(model.calls, 3);
    assert.equal(model.promptTokens, 3500);
    assert.equal(model.completionTokens, 350);
    assert.equal(model.cacheHitTokens, 2000);
    assert.equal(model.cacheMissTokens, 1500);
    assert.equal(model.cacheHitRate, 0.5714);

    const expectedCost = Number((run1.cost.cost + run2.cost.cost + run3.cost.cost).toFixed(6));
    assert.equal(report.totals.cost, expectedCost, `累计 ${report.totals.cost} ≠ 逐次相加 ${expectedCost}`);
    assert.equal(report.totals.totalTokens, 3850);
    assert.ok(report.pricingSource.includes('api-docs.deepseek.com'), '应带上单价来源');
    assert.ok(report.notes.length >= 2, '应带上口径说明');
    await harness.close();
    return `3 次调用 / 输入 3500 / 输出 350 / 命中率 ${report.totals.cacheHitRate} / ¥${report.totals.cost}`;
  });

  // ---------- ⑦ 自定义单价可覆盖 ----------
  await check('⑦ 自定义 pricing 覆盖官方价', async () => {
    const custom = { 'deepseek-flash': { aliases: ['deepseek-chat'], peak: { cacheHit: 1, cacheMiss: 2, output: 3 }, offPeak: { cacheHit: 1, cacheMiss: 2, output: 3 } } };
    const entry = computeUsageCost({ usage: usage(1_000_000, 1_000_000, 0), model: 'deepseek-chat', tier: 'offPeak', pricing: custom });
    // 1M×2 + 1M×3 = 5 元
    assert.equal(entry.cost, 5);
    const harness = await build({ name: 'custom-price', usageList: [usage(1_000_000, 1_000_000)], pricing: custom });
    await harness.run('一次');
    const report = harness.cost({ tier: 'offPeak' });
    assert.equal(report.totals.cost, 5, 'harness 级也要用自定义价');
    await harness.close();
    return '官方 ¥4 → 自定义 ¥5（1M 未命中 + 1M 输出）';
  });

  // ---------- ⑧ 官方价表快照（防止有人改错单价） ----------
  await check('⑧ 内置价表与官方刊例一致', () => {
    assert.deepEqual(PRICING_TABLE['deepseek-flash'].offPeak, { cacheHit: 0.02, cacheMiss: 1, output: 4 });
    assert.deepEqual(PRICING_TABLE['deepseek-flash'].peak, { cacheHit: 0.04, cacheMiss: 2, output: 8 });
    assert.deepEqual(PRICING_TABLE['deepseek-v4-pro'].offPeak, { cacheHit: 0.15, cacheMiss: 4.5, output: 13.5 });
    assert.deepEqual(PRICING_TABLE['deepseek-v4-pro'].peak, { cacheHit: 0.3, cacheMiss: 9, output: 27 });
    assert.equal(resolvePricing('deepseek-reasoner').canonicalModel, 'deepseek-v4-pro', 'reasoner 应归到 pro 价');
    return 'flash / pro 两档四组单价核对通过';
  });
  await check('跨峰谷按 run 记账，显式费率可重算', async () => {
    const h = await build({ name: 'mixed', usageList: [usage(1000, 200, 600)] });
    const now = Date.now;
    try {
      Date.now = () => Date.parse('2026-12-14T10:00:00+08:00');
      const a = await h.run('peak');
      Date.now = () => Date.parse('2026-12-14T20:00:00+08:00');
      const b = await h.run('offPeak');
      const expected = Number((a.cost.cost + b.cost.cost).toFixed(6));
      assert.equal(a.cost.cost, b.cost.cost * 2);
      assert.equal(h.cost().totals.cost, expected);
      assert.equal(h.cost().tier, 'mixed');
      assert.equal(h.cost({ tier: 'peak' }).totals.cost, a.cost.cost * 2);
      assert.equal(h.cost({ tier: 'peak' }).tier, 'peak');
      const restored = await createHarness({
        root: path.join(base, 'cost-restore'), restore: h.snapshot(),
        transport: async () => ({ message: { role: 'assistant', content: 'ok' } }),
      });
      assert.equal(restored.cost().totals.cost, expected);
      const fork = await createHarness({
        root: path.join(base, 'cost-fork'), restore: h.fork({ afterRound: 1 }),
        transport: async () => ({ message: { role: 'assistant', content: 'ok' } }),
      });
      assert.equal(fork.cost().totals.cost, a.cost.cost);
      assert.equal(fork.cost().tier, 'peak');
      await fork.close();
      restored.reset();
      assert.equal(restored.cost().totals.cost, 0);
      await restored.close();
    } finally {
      Date.now = now;
      await h.close();
    }
  });
} finally {
  const failures = results.filter((item) => !item.ok).length;
  console.log('');
  for (const item of results) {
    console.log(`[${item.ok ? 'PASS' : 'FAIL'}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
  }
  console.log('');
  console.log(`合计 ${results.length} 项，通过 ${results.length - failures} 项，失败 ${failures} 项`);
  await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  process.exitCode = failures === 0 ? 0 : 1;
}

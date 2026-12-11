/**
 * issue #3 / #4 / #8 验收：
 *   #3 模块工具拿到每实例独立的 ctx.state（不再依赖 globalThis）
 *   #4 业务失败可用 __outcome 表达，ok 只表示调用是否成功
 *   #8 工具加载失败给出可见原因，白名单报错带原因
 *
 *   node test/tool-context-acceptance.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from '../src/sdk.mjs';

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-ctxstate-'));

/** 计数器工具：每实例一份 ctx.state */
const COUNTER = `export const meta = {
  name: 'counter',
  description: '每次调用把实例状态 +1 并返回',
  parameters: { type: 'object', properties: {} },
  latencyMs: 0,
};
export default async (args, ctx) => {
  ctx.state.clicks = (ctx.state.clicks ?? 0) + 1;
  return { clicks: ctx.state.clicks, globalClicks: (globalThis.__ctxProbe = (globalThis.__ctxProbe ?? 0) + 1) };
};`;

/** 业务失败工具：用 __outcome 表达 */
const BIZ = `export const meta = {
  name: 'biz_fail',
  description: '固定返回业务失败',
  parameters: { type: 'object', properties: {} },
  latencyMs: 0,
};
export default async () => ({ __outcome: 'INPUT_CONFLICT', ok: false, error: 'INPUT_CONFLICT' });`;

async function prepareRoot(name, { withCounter = true, withBiz = true, badJson = false } = {}) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  if (withCounter) await fs.writeFile(path.join(root, 'tools', 'counter.mjs'), COUNTER, 'utf8');
  if (withBiz) await fs.writeFile(path.join(root, 'tools', 'biz_fail.mjs'), BIZ, 'utf8');
  if (badJson) await fs.writeFile(path.join(root, 'tools', 'broken.json'), '{bad json', 'utf8');
  return root;
}

const build = (root, extra = {}) =>
  createHarness({
    root,
    silent: true,
    disableMemoryRecall: true,
    disableKbIndex: true,
    transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
    ...extra,
  });

try {
  // ---------- ① #3 同一 harness 内 state 跨调用保持 ----------
  await check('① ctx.state 在同一 harness 内跨调用累积', async () => {
    const root = await prepareRoot('in-one');
    const h = await build(root);
    const first = JSON.parse((await h.registry.call('counter', {}, { round: 1 })).content);
    const second = JSON.parse((await h.registry.call('counter', {}, { round: 1 })).content);
    assert.equal(first.clicks, 1);
    assert.equal(second.clicks, 2);
    await h.close();
    return `两次调用 ctx.state.clicks = 1 → 2`;
  });

  // ---------- ② #3 两个 harness 的 state 互相隔离 ----------
  await check('② 两个 harness 的 ctx.state 互不影响（globalThis 才是共享的）', async () => {
    globalThis.__ctxProbe = 0;
    const rootA = await prepareRoot('iso-a');
    const rootB = await prepareRoot('iso-b');
    const a = await build(rootA);
    const b = await build(rootB);

    await a.registry.call('counter', {}, { round: 1 });
    await a.registry.call('counter', {}, { round: 1 });
    const fromB = JSON.parse((await b.registry.call('counter', {}, { round: 1 })).content);

    assert.equal(fromB.clicks, 1, 'state 跨实例串了');
    assert.ok(fromB.globalClicks >= 3, '对照组：globalThis 确实在共享（用来证明差异）');
    await a.close();
    await b.close();
    delete globalThis.__ctxProbe;
    return `B 的 state.clicks=1，而 globalThis 计数=${fromB.globalClicks}`;
  });

  // ---------- ③ #4 __outcome 被提取，ok 只表示调用成功 ----------
  await check('③ __outcome 提取为 outcome，并从回灌内容里移除', async () => {
    const root = await prepareRoot('biz');
    const h = await build(root);
    const result = await h.registry.call('biz_fail', {}, { round: 1 });

    assert.equal(result.callOk, true, '__outcome 不是调用异常');
    assert.equal(result.ok, false, '声明了非 ok 的 outcome，ok 应为 false');
    assert.equal(result.outcome, 'INPUT_CONFLICT');
    const payload = JSON.parse(result.content);
    assert.equal(payload.__outcome, undefined, '__outcome 泄漏进回灌内容了');
    assert.equal(payload.error, 'INPUT_CONFLICT');
    await h.close();
    return 'outcome=INPUT_CONFLICT / ok=false / callOk=true，标记已剥离';
  });

  // ---------- ④ #8 坏 JSON 工具：白名单报错带原因 ----------
  await check('④ 白名单引用加载失败的工具时，报错说明原因', async () => {
    const root = await prepareRoot('broken', { badJson: true });
    let message = '';
    try {
      await build(root, { tools: ['broken'] });
    } catch (err) {
      message = String(err.message);
    }
    assert.ok(message.includes('broken'), `报错里没有工具名：${message}`);
    assert.ok(message.includes('加载失败'), `报错里没有加载原因：${message}`);
    await fs.rm(root, { recursive: true, force: true });
    return message.slice(0, 120);
  });

  // ---------- ⑤ #8 silent:false 时把加载失败打出来 ----------
  await check('⑤ silent:false 时在 stderr 打出加载失败清单', async () => {
    const root = await prepareRoot('warn', { badJson: true });
    const lines = [];
    const original = console.error;
    console.error = (...args) => lines.push(args.join(' '));
    try {
      const h = await build(root, { silent: false });
      await h.close();
    } finally {
      console.error = original;
    }
    const joined = lines.join('\n');
    assert.ok(joined.includes('加载失败'), `没有输出加载失败：${joined.slice(0, 200)}`);
    assert.ok(joined.includes('broken.json'), '没有指出是哪个文件');
    await fs.rm(root, { recursive: true, force: true });
    return `${lines.length} 行警告`;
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

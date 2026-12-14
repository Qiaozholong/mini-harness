/**
 * AgentSession 构造形状验收（issue #24）。
 *
 *   node test/session-shape-acceptance.mjs
 *
 * 离线，不需要 API Key。验证「扁平」与「config/deps 分组」两种形状等价。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentSession } from '../src/agent.mjs';
import { Metrics } from '../src/metrics.mjs';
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

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-shape-'));
const answer = () => ({
  message: { role: 'assistant', content: 'ok' },
  usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
});

async function mkRoot(name) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  return root;
}

/** 用 SDK 已装配好的组件拼一个「分组形状」的 session */
function groupedSession(harness, config = {}, extraDeps = {}) {
  return new AgentSession({
    config: { silent: true, ...config },
    deps: {
      cfg: harness.session.cfg,
      llm: harness.session.llm,
      registry: harness.registry,
      memory: harness.memory,
      kb: harness.kb,
      trace: harness.trace,
      metrics: new Metrics(),
      world: harness.session.world,
      rng: harness.session.rng,
      ...extraDeps,
    },
  });
}

try {
  await check('① SDK 分组与扁平构造兼容，读写同源', async () => {
    const harness = await createHarness({ root: await mkRoot('flat'), silent: true, transport: async () => answer() });
    const session = harness.session;

    assert.ok(session instanceof AgentSession);
    assert.equal(typeof session.config, 'object', '缺 config 视图');
    assert.equal(typeof session.deps, 'object', '缺 deps 视图');
    assert.equal(session.config.silent, true);
    assert.equal(session.deps.llm, session.llm, 'deps.llm 应与 session.llm 同引用');
    assert.equal(session.deps.registry, harness.registry);
    const flat = new AgentSession({ ...session.deps, maxModelCalls: 3, metrics: new Metrics() });
    flat.config.maxModelCalls = 1;
    assert.equal(flat.maxModelCalls, 1);
    flat.systemAppend = 'flat';
    assert.equal(flat.config.systemAppend, 'flat');
    flat.deps.beforeTool = () => 'allow';
    assert.equal(flat.beforeTool, flat.deps.beforeTool);
    await flat.run('first');
    await flat.run('second');
    assert.equal(flat.lastRun.status, 'budget_exhausted');
    await harness.close();
    return 'config / deps 视图齐全且指向同一组件';
  });

  await check('② 分组形状能构造并跑完一轮（与扁平等价）', async () => {
    const harness = await createHarness({ root: await mkRoot('grouped'), silent: true, transport: async () => answer() });
    const grouped = groupedSession(harness);

    // 注意：session.run() 返回的是回答字符串；完整结果在 session.lastRun（harness.run 才直接返回 lastRun）
    const text = await grouped.run('你好');
    assert.equal(text, 'ok');
    assert.equal(grouped.lastRun.status, 'done');
    assert.equal(grouped.messages.filter((m) => m.role === 'user').length, 1);
    assert.ok(grouped.deps.metrics !== harness.metrics, '分组时用的是自己传入的 metrics');
    await harness.close();
    return `answer=${text}，status=${grouped.lastRun.status}，独立 metrics 正确注入`;
  });

  await check('③ 分组里的 config 真的影响行为', async () => {
    const harness = await createHarness({ root: await mkRoot('cfg'), silent: true, transport: async () => answer() });
    const grouped = groupedSession(harness, { memoryMode: 'off', maxModelCalls: 1, systemAppend: '【追加】只读' });

    assert.equal(grouped.config.memoryMode, 'off');
    assert.equal(grouped.memoryMode, 'off', '扁平字段应与分组同步');
    assert.equal(grouped.autoRecall, false, 'off 模式不该自动召回');
    assert.equal(grouped.maxModelCalls, 1);
    assert.equal(grouped.systemAppend, '【追加】只读');
    await harness.close();
    return 'memoryMode / maxModelCalls / systemAppend 都生效';
  });

  await check('④ deps 里的回调与共享引用原样保留', async () => {
    const harness = await createHarness({ root: await mkRoot('deps'), silent: true, transport: async () => answer() });
    const budget = { used: 0, limit: 5 };
    const beforeTool = () => ({ action: 'allow' });
    const grouped = groupedSession(harness, {}, { beforeTool, budget });

    assert.equal(grouped.deps.beforeTool, beforeTool);
    assert.equal(grouped.beforeTool, beforeTool);
    assert.equal(grouped.deps.budget, budget);
    assert.equal(grouped.budgetInfo().limit, 5, '共享预算引用应生效');
    await harness.close();
    return 'beforeTool 与 budgetRef 引用一致，limit=5 生效';
  });

  await check('⑤ 缺必需依赖时报错说明缺什么', async () => {
    let message = '';
    try {
      new AgentSession({ config: { silent: true } });
    } catch (err) {
      message = String(err.message);
    }
    assert.ok(message.includes('缺少必需依赖'), message);
    for (const key of ['llm', 'registry', 'memory', 'kb', 'trace']) {
      assert.ok(message.includes(key), `应点名 ${key}：${message}`);
    }
    return message.slice(0, 90);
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

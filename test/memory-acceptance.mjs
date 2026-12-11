/**
 * D 项验收：记忆模式、注入位置、只读观察者、上下文记录。
 *
 *   node test/memory-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from '../src/sdk.mjs';

const FACT = '盘点结论：A1001 走顺丰，夜间对账要看时效';
const QUERY = '盘点 对账 时效';
const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-memory-'));

async function build({ name, memoryMode, memoryInjection, observe }) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });

  const requests = [];
  const harness = await createHarness({
    root,
    seed: 3,
    silent: true,
    logRequests: true,
    memoryMode,
    memoryInjection,
    observe,
    transport: async (request) => {
      requests.push(structuredClone(request));
      return { message: { role: 'assistant', content: '收到' }, usage: { total_tokens: 4 } };
    },
  });
  await harness.remember(FACT, ['盘点']);
  return { harness, requests, root };
}

const systemOf = (request) => (request.messages.find((m) => m.role === 'system')?.content ?? '');
const lastUserOf = (request) => [...request.messages].reverse().find((m) => m.role === 'user');

try {
  // ---------- ① auto + system：召回进 system prompt ----------
  await check('① auto/system：召回注入 system prompt 并记录', async () => {
    const { harness, requests } = await build({ name: 'auto', memoryMode: 'auto', memoryInjection: 'system' });
    const result = await harness.run(QUERY);

    assert.ok(result.recall.hits.length >= 1, '结果里没有召回记录');
    assert.equal(result.recall.mode, 'auto');
    assert.equal(result.recall.injection, 'system');
    assert.ok(systemOf(requests[0]).includes('A1001'), 'system prompt 里没有召回内容');
    assert.equal(lastUserOf(requests[0]).content, QUERY, 'user 消息不该被加前缀');

    await harness.trace.flush();
    const log = await fs.readFile(result.traceFile, 'utf8');
    assert.ok(log.includes('"memory_recall"'), '轨迹里没有 memory_recall');
    await harness.close();
    return `召回 ${result.recall.hits.length} 条，落在 system`;
  });

  // ---------- ② manual：不自动注入，但工具还在 ----------
  await check('② manual：不自动召回，memory_search 仍可用', async () => {
    const { harness, requests } = await build({ name: 'manual', memoryMode: 'manual', memoryInjection: 'system' });
    const result = await harness.run(QUERY);

    assert.equal(result.recall.hits.length, 0);
    assert.equal(systemOf(requests[0]).includes('A1001'), false, 'manual 下不该自动注入');
    assert.ok(harness.toolNames().includes('memory_search'), 'manual 应保留记忆工具');
    await harness.close();
    return '未注入，工具保留';
  });

  // ---------- ③ off：工具与召回一起关掉 ----------
  await check('③ off：记忆工具消失，也不召回', async () => {
    const { harness, requests } = await build({ name: 'off', memoryMode: 'off' });
    const result = await harness.run(QUERY);

    const memoryTools = harness.toolNames().filter((name) => name.startsWith('memory_'));
    assert.deepEqual(memoryTools, [], `记忆工具没被收起：${memoryTools.join(', ')}`);
    assert.equal(result.recall.hits.length, 0);
    assert.equal(systemOf(requests[0]).includes('A1001'), false);
    await harness.close();
    return '无 memory_* 工具、无召回';
  });

  // ---------- ④ user-prefix：注入位置改到 user 消息 ----------
  await check('④ user-prefix：召回进 user 消息而不是 system', async () => {
    const { harness, requests } = await build({ name: 'prefix', memoryMode: 'auto', memoryInjection: 'user-prefix' });
    await harness.run(QUERY);

    assert.equal(systemOf(requests[0]).includes('A1001'), false, 'system 不该有召回');
    const user = lastUserOf(requests[0]);
    assert.ok(user.content.includes('相关记忆'), 'user 消息没有召回前缀');
    assert.ok(user.content.includes('A1001'), 'user 前缀里没有召回内容');
    assert.ok(user.content.endsWith(QUERY), '原始输入应保留在末尾');
    await harness.close();
    return '召回在 user 前缀，system 干净';
  });

  // ---------- ⑤ 观察者只读、抛错不中断 ----------
  await check('⑤ 观察者改不动实验，抛错也不中断', async () => {
    let sawBeforeModel = 0;
    const { harness } = await build({
      name: 'observers',
      memoryMode: 'auto',
      observe: {
        beforeRun: (payload) => {
          payload.input = '被观察者改坏了';
          payload.history = -1;
        },
        beforeModel: (payload) => {
          sawBeforeModel += 1;
          payload.messages.push({ role: 'user', content: '注入的假消息' });
        },
        afterModel: () => {
          throw new Error('观察者故意抛错');
        },
      },
    });

    const result = await harness.run(QUERY);
    assert.equal(result.status, 'done', '观察者抛错不该中断实验');
    assert.equal(result.rounds, 1);
    assert.ok(result.answer === '收到');
    assert.ok(sawBeforeModel >= 1, 'beforeModel 没被调用');

    await harness.trace.flush();
    const log = await fs.readFile(result.traceFile, 'utf8');
    assert.ok(log.includes('"observer_error"'), '抛错没被记录成 observer_error');
    const history = harness.history();
    assert.equal(
      history.some((m) => m.content === '注入的假消息'),
      false,
      '观察者改到了真实历史',
    );
    await harness.close();
    return '实验正常结束；改动被深拷贝隔离；抛错仅记 observer_error';
  });

  // ---------- ⑥ 上下文尺寸被记录（压缩前后有依据） ----------
  await check('⑥ context 事件记录每次调用前的消息数与字符数', async () => {
    const { harness } = await build({ name: 'context', memoryMode: 'auto' });
    const result = await harness.run(QUERY);
    await harness.trace.flush();

    const events = (await fs.readFile(result.traceFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const context = events.filter((event) => event.type === 'context');
    assert.equal(context.length, result.llmCalls, '每次模型调用都该有一条 context');
    for (const event of context) {
      assert.ok(Number.isInteger(event.messages) && event.messages > 0);
      assert.ok(Number.isFinite(event.chars) && event.chars > 0);
    }
    await harness.close();
    return `${context.length} 条 context，带 messages/chars`;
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

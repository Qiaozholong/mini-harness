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

async function build({
  name,
  memoryMode,
  memoryInjection,
  observe,
  system,
  systemAppend,
  messages,
  disableBuiltins,
  tools,
  rememberFact = true,
}) {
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
    system,
    systemAppend,
    messages,
    disableBuiltins,
    tools,
    transport: async (request) => {
      requests.push(structuredClone(request));
      return { message: { role: 'assistant', content: '收到' }, usage: { total_tokens: 4 } };
    },
  });
  if (rememberFact) await harness.remember(FACT, ['盘点']);
  return { harness, requests, root };
}

async function recallEventsOf(traceFile) {
  return (await fs.readFile(traceFile, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === 'memory_recall');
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

  // ---------- ⑦ 显式 system / 空串 / messages 中 system：命中但不注入，与 systemAppend / user-prefix 对照 ----------
  await check('⑦ 显式 system、空串与 messages 中 system 命中不注入，systemAppend 与 user-prefix 正确注入', async () => {
    const cases = [
      { name: 'explicit-role', system: 'ROLE', expectedSys: 'ROLE' },
      { name: 'explicit-empty', system: '', expectedSys: '' },
      { name: 'messages-system', messages: [{ role: 'system', content: 'MSG_SYS' }], expectedSys: 'MSG_SYS' },
    ];
    for (const item of cases) {
      const { harness, requests } = await build({
        name: item.name,
        memoryMode: 'auto',
        memoryInjection: 'system',
        system: item.system,
        messages: item.messages,
      });
      const result = await harness.run(QUERY);
      await harness.trace.flush();
      const [ev] = await recallEventsOf(result.traceFile);

      assert.equal(result.recall.hits.length, 1, `${item.name} 应命中 1 条`);
      assert.equal(result.recall.injected, false, `${item.name} 未注入，injected 应为 false`);
      assert.equal(result.recall.target, 'none', `${item.name} 实际 target 应为 none`);
      assert.equal(ev.hits.length, 1);
      assert.equal(ev.injected, false);
      assert.equal(ev.target, 'none');
      assert.equal(systemOf(requests[0]), item.expectedSys, `${item.name} 应保留原 system 文本`);
      assert.equal(lastUserOf(requests[0]).content, QUERY, `${item.name} user 不应带前缀`);
      await harness.close();
    }

    // 显式 ROLE + user-prefix：保留 ROLE，召回进 user
    const rolePrefix = await build({
      name: 'explicit-role-prefix',
      memoryMode: 'auto',
      memoryInjection: 'user-prefix',
      system: 'ROLE',
    });
    const rPrefix = await rolePrefix.harness.run(QUERY);
    await rolePrefix.harness.trace.flush();
    const [evPrefix] = await recallEventsOf(rPrefix.traceFile);
    assert.equal(rPrefix.recall.hits.length, 1);
    assert.equal(rPrefix.recall.injected, true);
    assert.equal(rPrefix.recall.target, 'user-prefix');
    assert.equal(evPrefix.injected, true);
    assert.equal(evPrefix.target, 'user-prefix');
    assert.equal(systemOf(rolePrefix.requests[0]), 'ROLE');
    assert.ok(lastUserOf(rolePrefix.requests[0]).content.includes('A1001'));
    await rolePrefix.harness.close();

    // 默认模板 + systemAppend：人设追加在默认模板后，召回进 system
    const appended = await build({
      name: 'system-append-recall',
      memoryMode: 'auto',
      memoryInjection: 'system',
      systemAppend: '角色：夜间巡检员',
    });
    const rAppend = await appended.harness.run(QUERY);
    await appended.harness.trace.flush();
    const [evAppend] = await recallEventsOf(rAppend.traceFile);
    assert.equal(rAppend.recall.injected, true);
    assert.equal(rAppend.recall.target, 'system');
    assert.equal(evAppend.injected, true);
    assert.equal(evAppend.target, 'system');
    assert.ok(systemOf(appended.requests[0]).includes('A1001'));
    assert.ok(systemOf(appended.requests[0]).includes('角色：夜间巡检员'));
    await appended.harness.close();

    return 'ROLE/空串/messages.system 均标 injected=false/target=none；user-prefix 与 systemAppend 注入准确';
  });

  // ---------- ⑧ 自动模板、none 与无记忆段落时的 target 对照 ----------
  await check('⑧ 自动模板命中/未命中、memoryInjection=none 与无 memory_write 时 target 与请求一致', async () => {
    const autoHit = await build({ name: 'auto-target', memoryMode: 'auto', memoryInjection: 'system' });
    const rHit = await autoHit.harness.run(QUERY);
    await autoHit.harness.trace.flush();
    const [evHit] = await recallEventsOf(rHit.traceFile);
    assert.equal(rHit.recall.injected, true);
    assert.equal(rHit.recall.target, 'system');
    assert.equal(evHit.injected, true);
    assert.equal(evHit.target, 'system');
    assert.ok(systemOf(autoHit.requests[0]).includes('A1001'));
    await autoHit.harness.close();

    const injNone = await build({ name: 'inj-none', memoryMode: 'auto', memoryInjection: 'none' });
    const rNone = await injNone.harness.run(QUERY);
    await injNone.harness.trace.flush();
    const [evNone] = await recallEventsOf(rNone.traceFile);
    assert.equal(rNone.recall.hits.length, 1);
    assert.equal(rNone.recall.injected, false);
    assert.equal(rNone.recall.target, 'none');
    assert.equal(evNone.injected, false);
    assert.equal(evNone.target, 'none');
    assert.equal(systemOf(injNone.requests[0]).includes('A1001'), false);
    assert.equal(lastUserOf(injNone.requests[0]).content, QUERY);
    await injNone.harness.close();

    const noMemTool = await build({
      name: 'no-builtins-auto',
      memoryMode: 'auto',
      memoryInjection: 'system',
      disableBuiltins: true,
    });
    const rNoTool = await noMemTool.harness.run(QUERY);
    await noMemTool.harness.trace.flush();
    const [evNoTool] = await recallEventsOf(rNoTool.traceFile);
    assert.equal(rNoTool.recall.hits.length, 1);
    assert.equal(rNoTool.recall.injected, false, '关掉内置记忆工具后默认模板不含记忆段，injected 应为 false');
    assert.equal(rNoTool.recall.target, 'none');
    assert.equal(evNoTool.injected, false);
    assert.equal(evNoTool.target, 'none');
    assert.equal(systemOf(noMemTool.requests[0]).includes('A1001'), false);
    await noMemTool.harness.close();

    return '自动模板=system，none 与无记忆段均标 injected=false/target=none';
  });

  // ---------- ⑨ 连续两轮运行：本轮新注入不残留 ----------
  await check('⑨ 连续两轮运行：首轮命中次轮未命中时，本轮 injected=false/target=none 且无残留注入', async () => {
    const sysTwo = await build({ name: 'two-runs-sys', memoryMode: 'auto', memoryInjection: 'system' });
    const s1 = await sysTwo.harness.run(QUERY);
    const s2 = await sysTwo.harness.run('无关问题 xyz');
    await sysTwo.harness.trace.flush();
    const sysEvents = await recallEventsOf(s2.traceFile);

    assert.equal(s1.recall.injected, true);
    assert.equal(s1.recall.target, 'system');
    assert.ok(systemOf(sysTwo.requests[0]).includes('A1001'));

    assert.equal(s2.recall.hits.length, 0);
    assert.equal(s2.recall.injected, false);
    assert.equal(s2.recall.target, 'none');
    assert.equal(sysEvents[1].injected, false);
    assert.equal(sysEvents[1].target, 'none');
    assert.equal(systemOf(sysTwo.requests[1]).includes('A1001'), false, '次轮 system 不应残留首轮召回');
    await sysTwo.harness.close();

    const prefixTwo = await build({
      name: 'two-runs-prefix',
      memoryMode: 'auto',
      memoryInjection: 'user-prefix',
      system: 'ROLE',
    });
    const p1 = await prefixTwo.harness.run(QUERY);
    const p2 = await prefixTwo.harness.run('无关问题 xyz');
    await prefixTwo.harness.trace.flush();
    const prefixEvents = await recallEventsOf(p2.traceFile);

    assert.equal(p1.recall.injected, true);
    assert.equal(p1.recall.target, 'user-prefix');
    assert.ok(lastUserOf(prefixTwo.requests[0]).content.includes('A1001'));

    assert.equal(p2.recall.hits.length, 0);
    assert.equal(p2.recall.injected, false);
    assert.equal(p2.recall.target, 'none');
    assert.equal(prefixEvents[1].injected, false);
    assert.equal(prefixEvents[1].target, 'none');
    assert.equal(lastUserOf(prefixTwo.requests[1]).content, '无关问题 xyz', '次轮新 user 不应残留前缀');
    await prefixTwo.harness.close();

    return 'system 与 user-prefix 连续两轮均无状态残留';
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

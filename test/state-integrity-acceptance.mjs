/**
 * 状态一致性验收（issue #21 / #22 / #23）。
 *
 *   node test/state-integrity-acceptance.mjs
 *
 * 离线，不需要 API Key。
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

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-state-'));
const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args ?? {}) },
});
const answer = (text) => ({
  message: { role: 'assistant', content: text },
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});

async function mkRoot(name) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'tools', 'noop.json'),
    JSON.stringify({ name: 'noop', description: '空操作', parameters: { type: 'object', properties: {} }, latencyMs: 0, response: { ok: true } }),
    'utf8',
  );
  return root;
}

const roles = (messages) => messages.filter((m) => m.role !== 'system').map((m) => m.role);

try {
  // ══════════ #22：记忆模式与注入位置随快照恢复 ══════════
  await check('#22 memoryMode=off 恢复后仍是 off（记忆工具不复活）', async () => {
    const root = await mkRoot('m-off');
    const src = await createHarness({ root, silent: true, memoryMode: 'off', transport: async () => answer('ok') });
    await src.run('随口说一句');
    const snap = src.snapshot();
    const dst = await createHarness({ root: await mkRoot('m-off-dst'), silent: true, restore: snap, transport: async () => answer('ok') });

    assert.equal(snap.config.memoryMode, 'off', '快照应记录 memoryMode');
    assert.equal(dst.session.memoryMode, 'off');
    assert.equal(dst.toolNames().some((n) => n.startsWith('memory_')), false, 'off 模式不该有记忆工具');
    assert.equal(dst.restored.memoryModeSource, 'snapshot');
    await src.close();
    await dst.close();
    return 'off → off，无 memory_* 工具，来源 snapshot';
  });

  await check('#22 memoryMode=manual 恢复后仍是 manual（有工具、无召回）', async () => {
    const src = await createHarness({ root: await mkRoot('m-manual'), silent: true, memoryMode: 'manual', transport: async () => answer('ok') });
    await src.run('说一句');
    const dst = await createHarness({ root: await mkRoot('m-manual-dst'), silent: true, restore: src.snapshot(), transport: async () => answer('ok') });
    assert.equal(dst.session.memoryMode, 'manual');
    assert.equal(dst.session.memoryInjection, 'system');
    assert.equal(dst.toolNames().includes('memory_write'), true, 'manual 应保留记忆工具');
    assert.equal(dst.session.autoRecall, false, 'manual 不该自动召回');
    await src.close();
    await dst.close();
    return 'manual → manual，工具在、召回关';
  });

  await check('#22 注入位置 user-prefix / none 都能恢复', async () => {
    const prefixSrc = await createHarness({
      root: await mkRoot('m-prefix'),
      silent: true,
      memoryInjection: 'user-prefix',
      transport: async () => answer('ok'),
    });
    await prefixSrc.run('x');
    const prefixDst = await createHarness({ root: await mkRoot('m-prefix-dst'), silent: true, restore: prefixSrc.snapshot(), transport: async () => answer('ok') });
    assert.equal(prefixDst.session.memoryInjection, 'user-prefix');
    assert.equal(prefixDst.restored.memoryInjectionSource, 'snapshot');

    const noneSrc = await createHarness({ root: await mkRoot('m-none'), silent: true, memoryInjection: 'none', transport: async () => answer('ok') });
    await noneSrc.run('x');
    const noneDst = await createHarness({ root: await mkRoot('m-none-dst'), silent: true, restore: noneSrc.snapshot(), transport: async () => answer('ok') });
    assert.equal(noneDst.session.memoryInjection, 'none');
    await prefixSrc.close();
    await prefixDst.close();
    await noneSrc.close();
    await noneDst.close();
    return 'user-prefix 与 none 均保持';
  });

  await check('#22 旧快照缺字段时明确标 derived，不静默扩权', async () => {
    const src = await createHarness({ root: await mkRoot('m-old'), silent: true, memoryMode: 'manual', transport: async () => answer('ok') });
    await src.run('x');
    const old = src.snapshot();
    delete old.config.memoryMode; // 保留能力标记时仍能识别 manual
    delete old.config.memoryInjection;

    const dst = await createHarness({ root: await mkRoot('m-old-dst'), silent: true, restore: old, transport: async () => answer('ok') });
    assert.equal(dst.restored.memoryModeSource, 'derived', '旧快照应标 derived');
    assert.equal(dst.session.memoryMode, 'manual', 'autoRecall=false 应派生为 manual 而不是 auto');
    assert.equal(dst.session.memoryInjection, 'system');
    assert.equal(dst.restored.memoryInjectionSource, 'derived');
    await src.close();
    await dst.close();
    delete old.config.memoryToolsEnabled;
    const legacy = await createHarness({ root: await mkRoot('legacy'), restore: old, transport: async () => answer('ok') });
    assert.equal(legacy.session.memoryMode, 'off');
    assert.equal(legacy.toolNames().includes('memory_search'), false);
    await legacy.close();
    return '有明确能力标记时恢复 manual，无法区分时关闭记忆工具';
  });

  await check('#22 显式参数优先于快照记录', async () => {
    const src = await createHarness({ root: await mkRoot('m-explicit'), silent: true, memoryMode: 'off', transport: async () => answer('ok') });
    await src.memory.add({ text: 'cobalt-record', tags: ['cobalt'] });
    const dst = await createHarness({
      root: await mkRoot('m-explicit-dst'),
      silent: true,
      restore: src.snapshot(),
      memoryMode: 'auto',
      memoryInjection: 'none',
      transport: async () => answer('ok'),
    });
    assert.equal(dst.session.memoryMode, 'auto');
    assert.equal(dst.session.memoryInjection, 'none');
    assert.equal(dst.restored.memoryModeSource, 'explicit');
    assert.equal((await dst.run('cobalt')).recall.hits.length, 1);
    let sent;
    const withRecall = await createHarness({
      root: await mkRoot('m-recall'), restore: src.snapshot(), memoryMode: 'auto',
      transport: async ({ messages }) => { sent = messages[0].content; return answer('ok'); },
    });
    await withRecall.run('cobalt');
    assert.match(sent, /cobalt-record/);
    await withRecall.close();
    await src.close();
    await dst.close();
    return '显式 auto/none 覆盖快照的 off/system';
  });

  // ══════════ #23：共享预算口径一致 ══════════
  await check('#23 共享预算：h.budget() 与 result.budget 完全一致', async () => {
    const budget = { used: 0, limit: 2 };
    const mk = () => createHarness({ root: path.join(base, 'budget-a'), silent: true, budget, transport: async () => answer('ok') });
    const a = await mk();
    const b = await mk();
    await a.run('x');
    const rb = await b.run('y');

    assert.deepEqual(
      { limit: rb.budget.limit, used: rb.budget.used, remaining: rb.budget.remaining, shared: rb.budget.shared },
      { limit: 2, used: 2, remaining: 0, shared: true },
    );
    const hb = b.budget();
    assert.equal(hb.limit, 2, 'h.budget().limit 不能是 null');
    assert.equal(hb.used, 2, 'h.budget().used 应是共享累计值');
    assert.equal(hb.remaining, 0);
    assert.equal(hb.shared, true);
    assert.equal(hb.localUsed, 1, '单实例已用要单列');
    await a.close();
    await b.close();
    return 'limit 2 / used 2 / remaining 0 / localUsed 1';
  });

  await check('#23 导出与查询同源，且耗尽后不再调用 transport', async () => {
    const budget = { used: 0, limit: 1 };
    let calls = 0;
    const h = await createHarness({
      root: await mkRoot('budget-b'),
      silent: true,
      budget,
      transport: async () => {
        calls += 1;
        return answer('ok');
      },
    });
    await h.run('第一次');
    const exported = h.export();
    assert.equal(exported.budget.limit, 1);
    assert.equal(exported.budget.used, 1);
    assert.equal(exported.budget.remaining, 0);

    const before = calls;
    const second = await h.run('第二次');
    assert.equal(second.status, 'budget_exhausted');
    assert.equal(calls, before, '耗尽后不能再发请求');
    assert.equal(h.budget().halted, true);
    assert.equal(h.budget().limit, 1, 'halted 路径也要保持一致口径');
    const third = await h.run('第三次');
    assert.deepEqual(third.budget, second.budget);
    assert.equal(calls, before);
    await h.close();
    return '导出一致；耗尽后 calls 未增加，halted=true';
  });

  // ══════════ #21：检查点分叉 ══════════
  await check('#21 fork 用检查点：多工具轮不夹带后续轮次', async () => {
    const root = await mkRoot('fork-1');
    let step = 0;
    const h = await createHarness({
      root,
      silent: true,
      tools: ['noop'],
      maxRounds: 4,
      transport: async () => {
        step += 1;
        if (step === 1) return { message: { role: 'assistant', content: '', tool_calls: [toolCall('c1', 'noop', {})] }, usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } };
        return answer('第一轮完成');
      },
    });
    await h.run('做第一件事');
    assert.deepEqual(h.session.checkpointRounds(), [1, 2], `检查点轮次应为 [1,2]，实际 ${h.session.checkpointRounds()}`);

    const forked = h.fork({ afterRound: 1 });
    assert.deepEqual(roles(forked.session.messages), ['user', 'assistant', 'tool'], '第 1 轮应止于工具结果');
    assert.equal(forked.forkedAfterRound, 1);
    assert.equal(forked.session.modelCalls, 1, '分叉点的 modelCalls 应是 1');
    await h.close();
    return 'roles=user→assistant→tool，modelCalls=1';
  });

  await check('#21 跨 run 的 fork 不会夹带后一次输入', async () => {
    const root = await mkRoot('fork-2');
    const h = await createHarness({ root, silent: true, tools: [], transport: async () => answer('ok') });
    await h.run('day1');
    await h.run('day2');

    const forked = h.fork({ afterRound: 1 });
    const texts = forked.session.messages.map((m) => String(m.content ?? ''));
    assert.equal(texts.some((t) => t.includes('day2')), false, '不能夹带 day2 的输入');
    assert.equal(texts.some((t) => t.includes('day1')), true, '应保留 day1');
    assert.equal(forked.session.modelCalls, 1);
    await h.close();
    return '只保留 day1，day2 未泄漏';
  });

  await check('#21 没有该轮检查点时明确报错并列出可用轮次', async () => {
    const root = await mkRoot('fork-3');
    const h = await createHarness({ root, silent: true, tools: [], transport: async () => answer('ok') });
    let message = '';
    try {
      h.fork({ afterRound: 1 });
    } catch (err) {
      message = String(err.message);
    }
    assert.ok(message.includes('检查点'), `报错应说明缺检查点：${message}`);
    assert.ok(message.includes('还没有'), message);

    await h.run('跑一轮');
    let second = '';
    try {
      h.fork({ afterRound: 42 });
    } catch (err) {
      second = String(err.message);
    }
    assert.ok(second.includes('42'), second);
    assert.ok(second.includes('1'), '应列出可用轮次 1');
    await h.close();
    return '两处都明确拒绝并给出可用轮次';
  });

  await check('#21 分叉是深拷贝：改分支不污染原实例', async () => {
    const root = await mkRoot('fork-4');
    const h = await createHarness({
      root,
      silent: true,
      tools: [],
      transport: async () => answer('ok'),
    });
    h.remember('原始记忆', { tags: ['origin'] });
    await h.run('day1');
    const forked = h.fork({ afterRound: 1 });

    forked.session.messages.push({ role: 'user', content: '分支里加的' });
    forked.memory.records.push({ id: 'x', text: '分支记忆', tags: [] });

    assert.equal(h.session.messages.some((m) => m.content === '分支里加的'), false, '原实例不该被污染');
    assert.equal(h.session.memory.size, 1, '原记忆不该被污染');
    const again = h.fork({ afterRound: 1 });
    assert.equal(again.session.messages.length, forked.session.messages.length - 1, '再次 fork 应是干净的检查点');
    await h.close();
    return '分支改动未回流，二次 fork 仍干净';
  });

  await check('#21 max_rounds 收尾也会留检查点', async () => {
    const root = await mkRoot('fork-5');
    let step = 0;
    const h = await createHarness({
      root,
      silent: true,
      tools: ['noop'],
      maxRounds: 2,
      transport: async () => {
        step += 1;
        return { message: { role: 'assistant', content: '', tool_calls: [toolCall(`c${step}`, 'noop', {})] }, usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 } };
      },
    });
    const result = await h.run('永远不停');
    assert.equal(result.status, 'max_rounds');
    assert.deepEqual(h.session.checkpointRounds(), [1, 2], `实际 ${h.session.checkpointRounds()}`);
    const forked = h.fork({ afterRound: 2 });
    assert.ok(roles(forked.session.messages).length >= 4);
    await h.close();
    return 'max_rounds 后仍可 fork 第 2 轮';
  });
  await check('捕获失败保留轮次空缺', async () => {
    const h = await createHarness({ root: await mkRoot('gap'), transport: async () => answer('ok') });
    h.world.state.bad = () => {};
    await h.run('first');
    h.world.state = {};
    await h.run('second');
    assert.throws(() => h.fork({ afterRound: 1 }), /检查点/);
    assert.deepEqual(h.session.checkpointRounds(), [2]);
    assert.equal(h.fork({ afterRound: 2 }).session.messages.at(-2).content, 'second');
    await h.close();
  });

  await check('恢复时覆盖 system，检查实际请求与历史', async () => {
    const src = await createHarness({ root: await mkRoot('prompt'), system: 'OLD', transport: async () => answer('ok') });
    await src.run('before');
    const snap = src.snapshot();
    await src.close();
    for (const system of ['NEW', '']) {
      const requests = [];
      const h = await createHarness({
        root: await mkRoot('prompt-' + system), restore: snap, system, systemAppend: 'suffix',
        transport: async ({ messages }) => { requests.push(structuredClone(messages)); return answer('ok'); },
      });
      await h.run('after');
      await h.run('again');
      for (const messages of requests) {
        assert.deepEqual(messages.filter(m => m.role === 'system').map(m => m.content), [system ? 'NEW\n\nsuffix' : 'suffix']);
        assert.equal(messages[1].content, 'before');
      }
      assert.equal(snap.session.messages[0].content, 'OLD');
      await h.close();
    }
  });

  await check('#30 恢复后 reset 清零独立预算，保留外部共享预算', async () => {
    for (const shared of [true, false]) {
      let calls = 0;
      const transport = async () => { calls++; return answer('ok'); };
      const budget = { limit: 1, used: 1 };
      const src = await createHarness({
        root: await mkRoot('src-' + shared), silent: true, transport,
        ...(shared ? { budget } : { maxModelCalls: 1 }),
      });
      await src.run('spend');
      const restore = src.snapshot();
      const dst = await createHarness({ root: await mkRoot('dst-' + shared), restore, silent: true, transport });
      const before = calls;
      assert.equal((await dst.run('blocked')).status, 'budget_exhausted');
      assert.equal(calls, before);
      dst.reset();
      assert.deepEqual(dst.budget(), { limit: 1, used: 0, remaining: 1, halted: false, shared: false, localUsed: 0 });
      assert.equal((await dst.run('resume')).status, 'done');
      assert.equal(calls, before + 1);
      if (shared) {
        assert.equal(restore.session.sharedBudget.used, 1);
        const linked = await createHarness({ root: await mkRoot('linked'), restore, budget, silent: true, transport });
        linked.reset();
        assert.equal(linked.budget().shared, true);
        assert.equal(budget.used, 1);
        assert.equal((await linked.run('blocked')).status, 'budget_exhausted');
        assert.equal(calls, before + 1);
        await linked.close();
      }
      await src.close();
      await dst.close();
    }
  });

  await check('#31 旧快照白名单提示记忆工具被禁用，显式 manual 可恢复', async () => {
    const transport = async () => answer('ok');
    const src = await createHarness({
      root: await mkRoot('old-list'), memoryMode: 'manual', tools: ['memory_search'], silent: true, transport,
    });
    await src.run('hello');
    const restore = src.snapshot();
    await src.close();
    delete restore.config.memoryMode;
    delete restore.config.memoryInjection;
    delete restore.config.memoryToolsEnabled;
    const opts = { root: await mkRoot('old-list-dst'), restore, silent: true, transport };
    await assert.rejects(createHarness(opts), /memory_search.*旧快照.*off.*memoryMode: 'manual'/);
    const dst = await createHarness({ ...opts, memoryMode: 'manual' });
    assert.deepEqual(dst.toolNames(), ['memory_search']);
    await dst.close();
  });

  await check('#32 最后一次请求可正常完成，额度用尽立即 halted', async () => {
    let calls = 0;
    const h = await createHarness({
      root: await mkRoot('last-call'), maxModelCalls: 1, silent: true,
      transport: async () => { calls++; return answer('ok'); },
    });
    const last = await h.run('last');
    assert.equal(last.status, 'done');
    assert.deepEqual(last.budget, { limit: 1, used: 1, remaining: 0, halted: true, shared: false, localUsed: 1 });
    assert.deepEqual(h.budget(), last.budget);
    assert.equal(calls, 1);
    assert.equal((await h.run('blocked')).status, 'budget_exhausted');
    assert.equal(calls, 1);
    await h.close();
  });

  await check('恢复时新预算允许继续，原预算仍阻止请求', async () => {
    let calls = 0;
    const src = await createHarness({ root: await mkRoot('spent'), budget: { limit: 1, used: 1 }, transport: async () => answer('ok') });
    await src.run('stop');
    const same = await createHarness({
      root: await mkRoot('same'), restore: src.snapshot(), transport: async () => answer('unexpected'),
    });
    assert.equal((await same.run('stop again')).status, 'budget_exhausted');
    assert.deepEqual(same.budget(), { ...src.budget(), shared: false });
    await same.close();
    const legacy = src.snapshot();
    delete legacy.session.sharedBudget;
    await assert.rejects(
      createHarness({ root: await mkRoot('legacy-budget'), restore: legacy, transport: async () => answer('unexpected') }),
      /budget 或 maxModelCalls/,
    );
    const dst = await createHarness({
      root: await mkRoot('resume'), restore: legacy, budget: { limit: 10, used: 0 },
      transport: async () => { calls++; return answer('ok'); },
    });
    assert.equal(dst.budget().halted, false);
    assert.equal((await dst.run('resume')).status, 'done');
    assert.equal(calls, 1);
    assert.equal((await src.run('still spent')).status, 'budget_exhausted');
    await src.close();
    await dst.close();
  });

  await check('模块工具状态经检查点和 JSON 往返，分支独立', async () => {
    const root = await mkRoot('counter');
    await fs.writeFile(path.join(root, 'tools', 'counter.mjs'), [
      "export const meta = { name: 'counter', description: '计数', parameters: { type: 'object' }, latencyMs: 0 };",
      "export default (_, {state}) => String(state.n = (state.n ?? 0) + 1);",
    ].join('\n'));
    const a = await createHarness({ root, transport: async () => answer('ok') });
    const count = async h => (await h.registry.call('counter')).content;
    assert.equal(await count(a), '1');
    await a.run('checkpoint');
    const restore = JSON.parse(JSON.stringify(a.fork({ afterRound: 1 })));
    assert.equal(await count(a), '2');
    const b = await createHarness({ root, restore, transport: async () => answer('ok') });
    assert.equal(await count(b), '2');
    assert.equal(await count(a), '3');
    b.registry.stateFor('counter').bad = new Map();
    assert.throws(() => b.snapshot(), /ctx.state/);
    await a.close();
    await b.close();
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

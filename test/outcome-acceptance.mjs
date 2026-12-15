/**
 * E 项验收：工具结果语义拆分 + 声明式返回体配置。
 *
 *   node test/outcome-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Metrics, diffCounts } from '../src/metrics.mjs';
import { createHarness } from '../src/sdk.mjs';
import { createRng } from '../src/random.mjs';
import { Trace } from '../src/trace.mjs';
import { ToolRegistry } from '../src/tools/registry.mjs';

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-outcome-'));
const toolsDir = path.join(base, 'tools');
await fs.mkdir(toolsDir, { recursive: true });

const specs = {
  'seq_three.json': {
    name: 'seq_three',
    description: '按调用次数返回三条不同读数',
    parameters: { type: 'object', properties: { zone: { type: 'string' } } },
    latencyMs: 0,
    sequence: [
      { code: 0, value: 'first', zone: '{{zone}}' },
      { code: 0, value: 'second' },
      { code: 0, value: 'third' },
    ],
  },
  'seq_cycle.json': {
    name: 'seq_cycle',
    description: '耗尽后循环',
    latencyMs: 0,
    sequence: [{ value: 1 }, { value: 2 }],
    onExhausted: 'cycle',
  },
  'seq_error.json': {
    name: 'seq_error',
    description: '耗尽后报错',
    latencyMs: 0,
    sequence: [{ value: 1 }],
    onExhausted: 'error',
  },
  'literal_arr.json': {
    name: 'literal_arr',
    description: '返回一个普通数组（不是轮换脚本）',
    latencyMs: 0,
    literalResponse: [1, 2, 3],
  },
  'round_rotation.json': {
    name: 'round_rotation',
    description: '旧语义：数组按 round 轮换',
    latencyMs: 0,
    response: [{ round: 'one' }, { round: 'two' }],
  },
  'from_file.json': {
    name: 'from_file',
    description: '从文件读返回体',
    latencyMs: 0,
    responseFile: 'payload.json',
  },
  'flaky.json': {
    name: 'flaky',
    description: '固定注入故障',
    latencyMs: 0,
    failRate: 1,
    response: { never: true },
  },
  'conflict.json': {
    name: 'conflict',
    description: '返回体配置冲突',
    latencyMs: 0,
    response: { a: 1 },
    sequence: [{ b: 2 }],
  },
};

await fs.writeFile(path.join(toolsDir, 'payload.json'), JSON.stringify({ from: 'file', n: 42 }), 'utf8');
for (const [file, spec] of Object.entries(specs)) {
  await fs.writeFile(path.join(toolsDir, file), `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
}

const trace = new Trace({ dir: path.join(base, 'logs'), runId: 'outcome-test', silent: true, echo: { log() {} } });
await trace.init();
const cfg = { paths: { tools: toolsDir } };
const memory = { size: 0, list: () => [], search: () => [], add: async () => null };
const kb = { size: 0, files: [], indexSummary: () => '', search: async () => [], read: async () => ({}) };
const registry = new ToolRegistry({ cfg, memory, kb, trace, rng: createRng(1) });
await registry.load();

try {
  // ---------- ① 注入故障 ≠ 调用失败 ----------
  await check('① 注入故障：callOk=true / inducedFault=true / outcome=induced_fault', async () => {
    const res = await registry.call('flaky', {}, { round: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.callOk, true, '注入故障不该被算成调用失败');
    assert.equal(res.inducedFault, true);
    assert.equal(res.outcome, 'induced_fault');
    assert.equal(res.environment, null, '环境是否改变必须标为不可知');
    return `ok=${res.ok} callOk=${res.callOk} inducedFault=${res.inducedFault}`;
  });

  // ---------- ② 未知工具是另一种失败 ----------
  await check('② 未知工具：outcome=unknown_tool / callOk=false', async () => {
    const res = await registry.call('no_such_tool', {});
    assert.equal(res.outcome, 'unknown_tool');
    assert.equal(res.callOk, false);
    assert.equal(res.inducedFault, false);
    return '未知工具与注入故障已分开';
  });

  // ---------- ③ sequence 按调用次数轮换，默认重复最后一条 ----------
  await check('③ sequence 按调用次数轮换 + 默认 repeat-last', async () => {
    const first = JSON.parse((await registry.call('seq_three', { zone: 'A' }, { round: 1 })).content);
    const second = JSON.parse((await registry.call('seq_three', {}, { round: 1 })).content);
    const third = JSON.parse((await registry.call('seq_three', {}, { round: 1 })).content);
    const fourth = JSON.parse((await registry.call('seq_three', {}, { round: 1 })).content);
    assert.equal(first.value, 'first');
    assert.equal(first.zone, 'A', 'sequence 条目应做参数插值');
    assert.equal(second.value, 'second');
    assert.equal(third.value, 'third');
    assert.equal(fourth.value, 'third', '默认耗尽策略应是 repeat-last');
    return 'first → second → third → third（且同一 round 内也推进）';
  });

  // ---------- ④ onExhausted 的另外两种策略 ----------
  await check('④ onExhausted：cycle 循环 / error 报错', async () => {
    const cycleSeq = [];
    for (let i = 0; i < 4; i += 1) cycleSeq.push(JSON.parse((await registry.call('seq_cycle', {}, { round: 1 })).content).value);
    assert.deepEqual(cycleSeq, [1, 2, 1, 2]);

    await registry.call('seq_error', {}, { round: 1 });
    const failed = await registry.call('seq_error', {}, { round: 1 });
    assert.equal(failed.callOk, false);
    assert.equal(failed.outcome, 'call_error');
    assert.ok(JSON.parse(failed.content).error.includes('sequence 已耗尽'));
    return 'cycle=[1,2,1,2]；error 转为 call_error 而不是静默重复';
  });

  // ---------- ⑤ literalResponse 原样返回 ----------
  await check('⑤ literalResponse：普通数组原样返回，不轮换不插值', async () => {
    const one = JSON.parse((await registry.call('literal_arr', {}, { round: 1 })).content);
    const two = JSON.parse((await registry.call('literal_arr', {}, { round: 2 })).content);
    assert.deepEqual(one, [1, 2, 3]);
    assert.deepEqual(two, [1, 2, 3]);
    return '两次都是 [1,2,3]';
  });

  // ---------- ⑥ 旧的 response 数组语义不变 ----------
  await check('⑥ response 数组仍按 round 轮换（旧语义未改）', async () => {
    const r1 = JSON.parse((await registry.call('round_rotation', {}, { round: 1 })).content);
    const r2 = JSON.parse((await registry.call('round_rotation', {}, { round: 2 })).content);
    const r3 = JSON.parse((await registry.call('round_rotation', {}, { round: 3 })).content);
    assert.equal(r1.round, 'one');
    assert.equal(r2.round, 'two');
    assert.equal(r3.round, 'one');
    return 'round 1→one / 2→two / 3→one';
  });

  // ---------- ⑦ responseFile ----------
  await check('⑦ responseFile 从文件读', async () => {
    const payload = JSON.parse((await registry.call('from_file', {}, { round: 1 })).content);
    assert.equal(payload.from, 'file');
    assert.equal(payload.n, 42);
    return 'payload.json 读取成功';
  });

  // ---------- ⑧ 冲突配置被拒并记录，而不是静默选一个 ----------
  await check('⑧ 返回体配置冲突：记录加载错误且不注册', () => {
    const conflict = registry.loadErrors.find((item) => item.file.endsWith('conflict.json'));
    assert.ok(conflict, '没有记录冲突错误');
    assert.ok(conflict.error.includes('冲突'), conflict.error);
    assert.equal(registry.allNames().includes('conflict'), false);
    return 'conflict.json 未注册，loadErrors 有记录';
  });

  // ---------- ⑨ 统计口径把失败拆开 ----------
  await check('⑨ toolStats 把注入故障与调用异常分开计', async () => {
    const metrics = new Metrics();
    const fault = await registry.call('flaky', {}, { round: 1 });
    metrics.recordTool({
      round: 1,
      tool: 'flaky',
      ok: fault.ok,
      outcome: fault.outcome,
      callOk: fault.callOk,
      inducedFault: fault.inducedFault,
      elapsedMs: fault.elapsedMs,
      content: fault.content,
    });
    const broken = await registry.call('no_such_tool', {});
    metrics.recordTool({
      round: 1,
      tool: 'no_such_tool',
      ok: broken.ok,
      outcome: broken.outcome,
      callOk: broken.callOk,
      inducedFault: broken.inducedFault,
      elapsedMs: broken.elapsedMs,
      content: broken.content,
    });

    const stats = Object.fromEntries(metrics.toolStats().map((item) => [item.tool, item]));
    assert.equal(stats.flaky.fail, 1);
    assert.equal(stats.flaky.inducedFaults, 1);
    assert.equal(stats.flaky.callFailed, 0);
    assert.deepEqual(stats.flaky.outcomes, { induced_fault: 1 });

    assert.equal(stats.no_such_tool.fail, 1);
    assert.equal(stats.no_such_tool.inducedFaults, 0);
    assert.equal(stats.no_such_tool.callFailed, 1);
    assert.deepEqual(stats.no_such_tool.outcomes, { unknown_tool: 1 });
    return 'flaky: 注入 1 / 异常 0；no_such_tool: 注入 0 / 异常 1';
  });

  // ---------- ⑩ Metrics.counts() 隔离嵌套 outcomes ----------
  await check('⑩ Metrics.counts() 隔离嵌套 outcomes：同工具多次/不同 outcome/新工具增量与累计准确', () => {
    const metrics = new Metrics();
    const step = (tool, outcome, ok = true, callOk = true) => {
      const before = metrics.counts();
      metrics.recordTool({ round: 1, tool, ok, outcome, callOk, elapsedMs: 1, content: '{}' });
      const delta = diffCounts(before, metrics.counts());
      return Object.fromEntries(delta.toolStats.map((item) => [item.tool, item.outcomes]));
    };

    const d1 = step('a', 'success');
    const d2 = step('a', 'success');
    const d3 = step('b', 'success');
    const d4 = step('a', 'call_error', false, false);

    assert.deepEqual(d1, { a: { success: 1 } }, `第 1 次 a 增量不对：${JSON.stringify(d1)}`);
    assert.deepEqual(d2, { a: { success: 1 } }, `第 2 次 a 增量不对（嵌套 outcomes 共享引用）：${JSON.stringify(d2)}`);
    assert.deepEqual(d3, { b: { success: 1 } }, `新工具 b 增量不对：${JSON.stringify(d3)}`);
    assert.deepEqual(d4, { a: { call_error: 1 } }, `同工具不同 outcome 增量不对：${JSON.stringify(d4)}`);

    const totals = Object.fromEntries(metrics.toolStats().map((item) => [item.tool, item.outcomes]));
    assert.deepEqual(totals, { a: { success: 2, call_error: 1 }, b: { success: 1 } });
    return 'a/a/b/a(error) 单次增量与累计 outcomes 均准确';
  });

  // ---------- ⑪ 跨 run 同工具、不同 outcome 与新工具 ----------
  await check('⑪ 跨 run 统计：同工具复调、不同 outcome 与新工具的 result.toolStats.outcomes 准确', async () => {
    const runRoot = path.join(base, 'cross-run-outcomes');
    await fs.mkdir(path.join(runRoot, 'tools'), { recursive: true });
    await fs.mkdir(path.join(runRoot, 'kb'), { recursive: true });
    await fs.writeFile(
      path.join(runRoot, 'tools', 'probe.json'),
      JSON.stringify({ name: 'probe', description: '探针', latencyMs: 0, sequence: [{ n: 1 }, { n: 2 }], onExhausted: 'error' }),
      'utf8',
    );
    await fs.writeFile(
      path.join(runRoot, 'tools', 'flaky.json'),
      JSON.stringify({ name: 'flaky', description: '故障', latencyMs: 0, failRate: 1, response: { ok: true } }),
      'utf8',
    );

    const call = (id, name) => ({ id, type: 'function', function: { name, arguments: '{}' } });
    let turn = 0;
    const harness = await createHarness({
      root: runRoot,
      silent: true,
      disableBuiltins: true,
      tools: ['probe', 'flaky'],
      transport: async (req) => {
        const lastUserIdx = req.messages.map((m) => m.role).lastIndexOf('user');
        const toolMsgs = req.messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool');
        if (!toolMsgs.length) {
          turn += 1;
          if (turn === 1) return { message: { role: 'assistant', content: '', tool_calls: [call('c1', 'probe')] }, usage: { total_tokens: 5 } };
          if (turn === 2) return { message: { role: 'assistant', content: '', tool_calls: [call('c2', 'probe'), call('c3', 'flaky')] }, usage: { total_tokens: 5 } };
          return { message: { role: 'assistant', content: '', tool_calls: [call('c4', 'probe')] }, usage: { total_tokens: 5 } };
        }
        return { message: { role: 'assistant', content: `done-${turn}` }, usage: { total_tokens: 3 } };
      },
    });

    const r1 = await harness.run('run1');
    const r2 = await harness.run('run2');
    const r3 = await harness.run('run3');

    const mapOutcomes = (stats) => Object.fromEntries(stats.map((item) => [item.tool, item.outcomes]));
    assert.deepEqual(mapOutcomes(r1.toolStats), { probe: { ok: 1 } });
    assert.deepEqual(mapOutcomes(r2.toolStats), { probe: { ok: 1 }, flaky: { induced_fault: 1 } });
    assert.deepEqual(mapOutcomes(r3.toolStats), { probe: { call_error: 1 } });
    assert.deepEqual(mapOutcomes(harness.stats().toolStats), {
      probe: { ok: 2, call_error: 1 },
      flaky: { induced_fault: 1 },
    });

    await harness.close();
    return '3 次 run 单次与累计 outcomes 全部对齐';
  });
} finally {
  const failures = results.filter((item) => !item.ok).length;
  console.log('');
  for (const item of results) {
    console.log(`[${item.ok ? 'PASS' : 'FAIL'}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
  }
  console.log('');
  console.log(`合计 ${results.length} 项，通过 ${results.length - failures} 项，失败 ${failures} 项`);
  await trace.flush();
  await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  process.exitCode = failures === 0 ? 0 : 1;
}

/**
 * Issue #1 验收：beforeTool 前置策略钩子（allow / veto / rewrite）。
 *
 *   node test/policy-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from '../src/sdk.mjs';

const TASK = '读一次温度并给出建议。';
const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args ?? {}) },
});

const FIXTURES = {
  'seq_probe.json': {
    name: 'seq_probe',
    description: '内部带调用计数器：按调用次数依次返回（用于验证拦截时是否真的没执行）',
    parameters: { type: 'object', properties: { zone: { type: 'string' } } },
    latencyMs: 0,
    sequence: [{ call: 1, zone: '{{zone}}' }, { call: 2, zone: '{{zone}}' }],
  },
  'echo_zone.json': {
    name: 'echo_zone',
    description: '回显收到的 zone 参数',
    parameters: { type: 'object', properties: { zone: { type: 'string' } } },
    latencyMs: 0,
    response: { ok: true, zone: '{{zone}}' },
  },
};

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-policy-'));

async function buildHarness({ name, beforeTool = null, afterTool = null, script }) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  for (const [file, spec] of Object.entries(FIXTURES)) {
    await fs.writeFile(path.join(root, 'tools', file), `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  }

  const requests = [];
  const transport = async (request) => {
    requests.push(structuredClone(request));
    return script(requests.length, request);
  };

  const harness = await createHarness({
    root,
    seed: 7,
    silent: true,
    logRequests: true,
    disableBuiltins: true,
    disableMemoryRecall: true,
    disableKbIndex: true,
    tools: ['seq_probe', 'echo_zone'],
    beforeTool,
    afterTool,
    transport,
  });

  return { harness, requests };
}

const finalScript = (name) => (step) =>
  step === 1
    ? {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [toolCall('call-probe', 'seq_probe', { zone: 'A' }), toolCall('call-echo', name, { zone: 'A' })],
        },
        usage: { total_tokens: 10 },
      }
    : { message: { role: 'assistant', content: '完成' }, usage: { total_tokens: 5 } };

try {
  // ---------- ① veto 不产生副作用 ----------
  await check('① veto 不执行工具：调用计数器未推进', async () => {
    const { harness } = await buildHarness({
      name: 'veto',
      beforeTool: ({ tool }) => (tool === 'seq_probe' ? { action: 'veto', reason: '测试拦截' } : undefined),
      script: finalScript('echo_zone'),
    });

    const result = await harness.run(TASK);
    const call = result.toolCalls.find((item) => item.tool === 'seq_probe');
    assert.ok(call, '没有记录被拦截的调用');
    assert.equal(call.blocked, true);
    assert.equal(call.outcome, 'blocked_by_policy');
    assert.equal(call.elapsedMs, 0, '被拦截的调用不该有耗时');

    // 关键：sequence 计数器没推进 —— 说明 registry.call 真的没被调用
    const probe = await harness.registry.call('seq_probe', { zone: 'X' }, { round: 1 });
    assert.deepEqual(JSON.parse(probe.content), { call: 1, zone: 'X' });
    await harness.close();
    return '被拦截调用计时 0ms，sequence 仍停在 call:1';
  });

  // ---------- ② veto 后模型能继续对话（tool_call_id 对得上） ----------
  await check('② veto 结果以 role:tool 回灌，下一轮不因 id 缺失报错', async () => {
    const { harness, requests } = await buildHarness({
      name: 'veto-continue',
      beforeTool: ({ tool }) => (tool === 'seq_probe' ? { action: 'veto', reason: '测试拦截' } : undefined),
      script: finalScript('echo_zone'),
    });

    const result = await harness.run(TASK);
    assert.equal(result.status, 'done');

    const second = requests[1];
    const toolMessage = second.messages.find((item) => item.role === 'tool' && item.tool_call_id === 'call-probe');
    assert.ok(toolMessage, '第二轮请求里缺少对应的 tool 消息');
    const payload = JSON.parse(toolMessage.content);
    assert.equal(payload.error, 'BLOCKED_BY_POLICY');
    assert.equal(payload.reason, '测试拦截');

    assert.equal(result.blockedCount, 1);
    const stat = result.toolStats.find((item) => item.tool === 'seq_probe');
    assert.equal(stat.blocked, 1);
    assert.equal(stat.callFailed, 0, '策略拦截不该计进调用异常');
    assert.deepEqual(stat.outcomes, { blocked_by_policy: 1 });
    await harness.close();
    return 'BLOCKED_BY_POLICY 已回灌，blocked=1 / callFailed=0';
  });

  // ---------- ③ rewrite 生效，两个 args 都留存 ----------
  await check('③ rewrite：工具收到改写后的 args，原始 args 留在轨迹里', async () => {
    const { harness } = await buildHarness({
      name: 'rewrite',
      beforeTool: ({ tool }) => (tool === 'echo_zone' ? { action: 'rewrite', args: { zone: 'Z' }, reason: '改参数' } : undefined),
      script: finalScript('echo_zone'),
    });

    const result = await harness.run(TASK);
    const call = result.toolCalls.find((item) => item.tool === 'echo_zone');
    assert.deepEqual(JSON.parse(call.content), { ok: true, zone: 'Z' }, '工具没收到改写后的参数');
    assert.deepEqual(call.args, { zone: 'Z' });
    assert.deepEqual(call.originalArgs, { zone: 'A' }, '原始入参没留存');

    await harness.trace.flush();
    const log = await fs.readFile(result.traceFile, 'utf8');
    assert.ok(log.includes('"tool_rewritten"'), '轨迹里没有 tool_rewritten 事件');
    const event = log
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .find((item) => item.type === 'tool_rewritten');
    assert.deepEqual(event.original_args, { zone: 'A' });
    assert.deepEqual(event.args, { zone: 'Z' });
    await harness.close();
    return '工具收 Z / 原始 A，轨迹成对留存';
  });

  // ---------- ④ 异常隔离：抛错走 intervention_error，不伪装成拦截 ----------
  await check('④ beforeTool 抛错：intervention_error 且无 tool_blocked 事件', async () => {
    const { harness, requests } = await buildHarness({
      name: 'boom',
      beforeTool: () => {
        throw new Error('策略脚本 bug');
      },
      script: finalScript('echo_zone'),
    });

    const result = await harness.run(TASK);
    assert.equal(result.status, 'intervention_error');
    assert.ok(result.answer.includes('beforeTool 抛错'), result.answer);
    assert.equal(requests.length, 1, '不该继续发请求');

    await harness.trace.flush();
    const log = await fs.readFile(result.traceFile, 'utf8');
    const events = log
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const errorEvent = events.find((item) => item.type === 'intervention_error');
    assert.ok(errorEvent, '轨迹里没有 intervention_error');
    assert.equal(errorEvent.phase, 'before');
    assert.equal(events.some((item) => item.type === 'tool_blocked'), false, '不该产生拦截事件');
    await harness.close();
    return 'status=intervention_error，phase=before，无 tool_blocked';
  });

  // ---------- ⑤ afterTool 拿到「有效 args + 原始 args」 ----------
  await check('⑤ afterTool 收到有效 args 与原始 args', async () => {
    let seen = null;
    const { harness } = await buildHarness({
      name: 'layers',
      beforeTool: ({ tool, args }) =>
        tool === 'echo_zone' && args.zone === 'A' ? { action: 'rewrite', args: { zone: 'Z' }, reason: '改参数' } : undefined,
      afterTool: (context) => {
        if (context.tool === 'echo_zone') seen = context;
        return undefined;
      },
      script: finalScript('echo_zone'),
    });

    await harness.run(TASK);
    assert.ok(seen, 'afterTool 没被调用');
    assert.deepEqual(seen.args, { zone: 'Z' }, 'afterTool 收到的是改写前的参数');
    assert.deepEqual(seen.originalArgs, { zone: 'A' });
    assert.equal(seen.callId, 'call-echo');
    await harness.close();
    return 'args=Z / originalArgs=A（两层看到的不是同一个值，符合预期）';
  });

  // ---------- ⑥ 可复现：不引入新随机源 ----------
  await check('⑥ 同 seed 两次运行观测字段一致', async () => {
    const strip = (result) =>
      result.toolCalls.map((call) => ({
        tool: call.tool,
        ok: call.ok,
        outcome: call.outcome,
        blocked: call.blocked,
        args: call.args,
        content: call.content,
      }));

    const build = async (name) =>
      buildHarness({
        name,
        beforeTool: ({ tool }) => (tool === 'seq_probe' ? { action: 'veto', reason: '测试拦截' } : undefined),
        script: finalScript('echo_zone'),
      });

    const first = await build('repeat-1');
    const second = await build('repeat-2');
    const a = strip(await first.harness.run(TASK));
    const b = strip(await second.harness.run(TASK));
    assert.deepEqual(b, a);
    await first.harness.close();
    await second.harness.close();
    return '两次逐字段一致';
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

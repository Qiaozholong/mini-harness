/**
 * issue #5 验收：`beforeTool` 的 defer —— 挂起等外部决策。
 *
 *   node test/defer-acceptance.mjs
 *
 * 离线，不需要 API Key。defer 在这里表现为「在 run 内部 await 一个决策」，
 * 不做跨进程挂起（那需要另一套 run 恢复机制，见 docs 里的边界说明）。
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

const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args ?? {}) },
});

const SENSOR = `export const meta = {
  name: 'read_sensor',
  description: '读一次温度',
  parameters: { type: 'object', properties: {} },
  latencyMs: 0,
};
export default async (args, ctx) => {
  ctx.state.calls = (ctx.state.calls ?? 0) + 1;
  return { temperature: 24, calls: ctx.state.calls };
};`;

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-defer-'));

async function build({ name, beforeTool, deferResolver }) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.writeFile(path.join(root, 'tools', 'read_sensor.mjs'), SENSOR, 'utf8');

  let step = 0;
  const harness = await createHarness({
    root,
    silent: true,
    disableBuiltins: true,
    memoryMode: 'off',
    tools: ['read_sensor'],
    beforeTool,
    deferResolver,
    transport: async () => {
      step += 1;
      return step === 1
        ? {
            message: { role: 'assistant', content: '', tool_calls: [toolCall('c-read', 'read_sensor', {})] },
            usage: { total_tokens: 8 },
          }
        : { message: { role: 'assistant', content: '完成' }, usage: { total_tokens: 3 } };
    },
  });
  return harness;
}

const askDefer = () => ({ action: 'defer', reason: '锁屏类操作需要人确认' });

try {
  // ---------- ① 批准：工具真的执行了 ----------
  await check('① defer + approve：工具执行，计数 +1，轨迹有两步记录', async () => {
    let asked = null;
    const harness = await build({
      name: 'approve',
      beforeTool: askDefer,
      deferResolver: async (info) => {
        asked = info;
        return { approve: true, reason: '已确认' };
      },
    });

    const result = await harness.run('读一次温度');
    assert.equal(result.status, 'done');
    assert.equal(result.deferredCount, 1, 'deferredCount 没记');
    assert.ok(asked && asked.tool === 'read_sensor' && asked.callId === 'c-read', '解析器没拿到上下文');
    assert.equal(asked.reason, '锁屏类操作需要人确认');

    const call = result.toolCalls.find((item) => item.tool === 'read_sensor');
    assert.equal(call.deferred, true);
    assert.equal(call.ok, true, '批准后应当真的执行成功');
    assert.equal(JSON.parse(call.content).calls, 1, '工具没被执行');

    await harness.trace.flush();
    const log = await fs.readFile(result.traceFile, 'utf8');
    assert.ok(log.includes('"tool_deferred"'), '缺 tool_deferred');
    assert.ok(log.includes('"tool_deferred_decided"'), '缺 tool_deferred_decided');
    await harness.close();
    return '批准 → 执行成功，两个轨迹事件都在';
  });

  // ---------- ② 拒绝：不执行，按策略拦截回灌 ----------
  await check('② defer + reject：不执行工具，结果为 BLOCKED_BY_POLICY', async () => {
    const harness = await build({
      name: 'reject',
      beforeTool: askDefer,
      deferResolver: async () => ({ approve: false, reason: '用户不同意' }),
    });

    const result = await harness.run('读一次温度');
    const call = result.toolCalls.find((item) => item.tool === 'read_sensor');
    assert.equal(call.blocked, true);
    assert.equal(call.deferred, true);
    assert.equal(call.outcome, 'blocked_by_policy');
    const payload = JSON.parse(call.content);
    assert.equal(payload.error, 'BLOCKED_BY_POLICY');
    assert.equal(payload.reason, '用户不同意');
    assert.equal(result.blockedCount, 1);
    await harness.close();
    return '拒绝 → 未执行，理由传给模型';
  });

  // ---------- ③ 没配 resolver：明确报错，不静默放行 ----------
  await check('③ 只有 defer 没有 deferResolver：直接报 intervention_error', async () => {
    const harness = await build({ name: 'no-resolver', beforeTool: askDefer });
    const result = await harness.run('读一次温度');
    assert.equal(result.status, 'intervention_error');
    assert.ok(result.answer.includes('deferResolver'), result.answer);
    await harness.close();
    return '不会被静默当成 allow/veto';
  });

  // ---------- ④ 解析器抛错：同样是干预错误，不伪装成工具故障 ----------
  await check('④ deferResolver 抛错走 intervention_error', async () => {
    const harness = await build({
      name: 'resolver-boom',
      beforeTool: askDefer,
      deferResolver: async () => {
        throw new Error('审批服务超时');
      },
    });
    const result = await harness.run('读一次温度');
    assert.equal(result.status, 'intervention_error');
    assert.ok(result.answer.includes('审批服务超时'), result.answer);
    await harness.close();
    return '解析器异常不冒充工具失败';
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

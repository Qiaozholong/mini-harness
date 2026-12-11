/**
 * B 项验收：世界（World）与虚拟时钟。
 *
 *   node test/world-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from '../src/sdk.mjs';
import { createWorld } from '../src/world.mjs';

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

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-world-'));

// 一个从 world 读虚拟时间的 JS 工具；每次调用同时记一条观察与一条动作
const SENSOR_TOOL = `export const meta = {
  name: 'read_sensor',
  description: '读取温室当前温度（虚拟时钟）',
  parameters: { type: 'object', properties: {} },
  latencyMs: 0,
};
export default async (args, ctx) => {
  const world = ctx.world;
  world.observe({ kind: 'temperature', value: 24 });
  world.apply({ kind: 'valve', action: 'open' });
  return { temperature: 24, virtualTime: world.now, worldLabel: world.label ?? null };
};`;

async function build({ name, world, transport }) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  await fs.writeFile(path.join(root, 'tools', 'read_sensor.mjs'), SENSOR_TOOL, 'utf8');

  // 包一层步数：剧本函数按「第几次请求」决定回什么
  let step = 0;
  const wrapped = async (request) => {
    step += 1;
    return transport(step, request);
  };

  return createHarness({
    root,
    seed: 11,
    silent: true,
    logRequests: true,
    disableBuiltins: true,
    tools: ['read_sensor'],
    world,
    transport: wrapped,
  });
}

const finalAnswer = { message: { role: 'assistant', content: '完成' }, usage: { total_tokens: 5 } };
const callSensor = {
  message: { role: 'assistant', content: '', tool_calls: [toolCall('call-sensor', 'read_sensor', {})] },
  usage: { total_tokens: 9 },
};
const oneCallThenStop = (step) => (step === 1 ? callSensor : finalAnswer);

try {
  // ---------- ① 工具拿到的 world 是同一个实例 ----------
  await check('① 同一 harness 内工具共享同一个 world', async () => {
    const world = createWorld({ label: 'g1', startedAt: 1000 });
    const harness = await build({ name: 'shared', world, transport: async () => callSensor });

    // 连调两次（第二次直接走 registry，排除模型因素）
    const first = JSON.parse((await harness.registry.call('read_sensor', {}, { round: 1 })).content);
    world.advance(500);
    const second = JSON.parse((await harness.registry.call('read_sensor', {}, { round: 1 })).content);

    assert.equal(first.virtualTime, 1000);
    assert.equal(second.virtualTime, 1500, '第二次调用应看到推进后的虚拟时间');
    assert.equal(harness.world, world, 'harness.world 应是同一个对象');
    await harness.close();
    return `虚拟时间 1000 → 1500，同一个 world 实例`;
  });

  // ---------- ② 观察与动作分开记 ----------
  await check('② observations 与 actions 分开记录', async () => {
    const world = createWorld({ label: 'g2' });
    const harness = await build({ name: 'split', world, transport: async () => callSensor });
    await harness.registry.call('read_sensor', {}, { round: 1 });
    await harness.registry.call('read_sensor', {}, { round: 1 });

    assert.equal(world.observations.length, 2);
    assert.equal(world.actions.length, 2);
    assert.equal(world.observations[0].kind, 'temperature');
    assert.equal(world.actions[0].kind, 'valve');
    assert.ok(world.observations[0].realTime, '应同时记真实时间');
    await harness.close();
    return `观察 ${world.observations.length} 条 / 动作 ${world.actions.length} 条，各自带 virtualTime 与 realTime`;
  });

  // ---------- ③ run 里分开记「虚拟唤醒时刻」与「真实耗时」 ----------
  await check('③ run 结果区分虚拟时间与真实耗时', async () => {
    const world = createWorld({ label: 'g3', startedAt: 5000 });
    const harness = await build({ name: 'clock', world, transport: oneCallThenStop });
    const result = await harness.run('读一次传感器');
    assert.equal(result.virtualTime.start, 5000);
    assert.equal(result.virtualTime.end, 5000, '模型没推进虚拟时间，起止应相同');
    assert.ok(result.durationMs >= 0, '真实耗时单独记');
    await harness.close();
    return `virtual ${result.virtualTime.start}→${result.virtualTime.end} / real ${result.durationMs}ms`;
  });

  // ---------- ④ 轨迹里每条工具结果带 virtual_now ----------
  await check('④ 轨迹与 context 事件记录虚拟时刻', async () => {
    const world = createWorld({ label: 'g4', startedAt: 250 });
    const harness = await build({ name: 'trace', world, transport: oneCallThenStop });
    const result = await harness.run('读一次');
    await harness.trace.flush();
    const events = (await fs.readFile(result.traceFile, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));

    const start = events.find((event) => event.type === 'run_start');
    const tool = events.find((event) => event.type === 'tool_result');
    const context = events.find((event) => event.type === 'context');
    assert.equal(start.virtual_now, 250);
    assert.equal(tool.virtual_now, 250);
    assert.ok(context && typeof context.messages === 'number' && typeof context.chars === 'number');
    assert.ok(start.real_started_at, '应记录真实开始时刻');
    await harness.close();
    return 'run_start / tool_result / context 都带 virtual_now';
  });

  // ---------- ⑤ 快照带虚拟时间，恢复后世界状态与时钟继续 ----------
  await check('⑤ 快照恢复世界状态与虚拟时钟', async () => {
    const world = createWorld({ label: 'g5', startedAt: 0, state: { crop: 'tomato' } });
    const harness = await build({ name: 'snap-src', world, transport: oneCallThenStop });
    await harness.run('读一次');
    world.advance(3600_000);
    world.state.crop = 'tomato-2';

    const snap = harness.snapshot();
    assert.equal(snap.virtualTime.now, 3600_000);
    assert.equal(snap.virtualTime.state.crop, 'tomato-2');

    const dstRoot = path.join(base, 'snap-dst');
    await fs.mkdir(path.join(dstRoot, 'tools'), { recursive: true });
    await fs.writeFile(path.join(dstRoot, 'tools', 'read_sensor.mjs'), SENSOR_TOOL, 'utf8');
    const h2 = await createHarness({ root: dstRoot, restore: snap, transport: async () => finalAnswer, silent: true });

    assert.equal(h2.world.now, 3600_000);
    assert.equal(h2.world.state.crop, 'tomato-2');
    assert.equal(h2.world.observations.length, world.observations.length);
    await h2.close();
    await harness.close();
    return `虚拟时钟恢复到 ${h2.world.now}ms，状态 ${h2.world.state.crop}`;
  });

  // ---------- ⑥ 两个 harness 的世界互不影响 ----------
  await check('⑥ 两个 harness 的 world 互相隔离', async () => {
    const worldA = createWorld({ label: 'A' });
    const worldB = createWorld({ label: 'B' });
    const a = await build({ name: 'iso-a', world: worldA, transport: async () => callSensor });
    const b = await build({ name: 'iso-b', world: worldB, transport: async () => callSensor });

    await a.registry.call('read_sensor', {}, { round: 1 });
    worldA.advance(999);
    await b.registry.call('read_sensor', {}, { round: 1 });

    assert.equal(worldA.now, 999);
    assert.equal(worldB.now, 0, 'B 的时钟不该被 A 推进');
    assert.equal(worldA.observations.length, 1);
    assert.equal(worldB.observations.length, 1);
    await a.close();
    await b.close();
    return 'A 推进 999，B 仍为 0';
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

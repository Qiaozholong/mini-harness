/**
 * 长期任务示例：虚拟时钟 + 共享 world（B 项）。
 *
 *   node examples/greenhouse-world.mjs                 # 离线假模型，6 个唤醒周期
 *   node examples/greenhouse-world.mjs --cycles 12     # 更多周期
 *
 * 分层：
 *   真实状态   world.state      —— 外部实验脚本自己约定（这里只有温度与风扇）
 *   传感器读数 world.observations —— 工具观察到的
 *   执行器效果 world.actions     —— 工具让世界发生的
 *   虚拟时间   world.now         —— 由脚本推进，与真实耗时无关
 *
 * 种植逻辑与定时干预都写在本脚本里，harness 只负责循环与记录。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from '../index.mjs';
import { createWorld } from '../src/world.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const flag = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index > -1 && process.argv[index + 1] ? Number(process.argv[index + 1]) : fallback;
};
const CYCLES = flag('--cycles', 6);
const WAKE_INTERVAL_MS = flag('--interval', 2 * 3600 * 1000); // 每 2 小时唤醒一次

const READ_SENSOR = `export const meta = {
  name: 'read_sensor',
  description: '读取温室温度（来自共享 world 的真实状态）',
  parameters: { type: 'object', properties: {} },
  latencyMs: 0,
};
export default async (args, ctx) => {
  const world = ctx.world;
  const temperature = world.state.temperature;
  world.observe({ sensor: 'temperature', value: temperature });
  return { temperature, unit: 'C', virtualTime: world.now };
};`;

const SET_FAN = `export const meta = {
  name: 'set_fan',
  description: '开关风扇；开时每周期降温 3 度',
  parameters: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] },
  latencyMs: 0,
};
export default async ({ on }, ctx) => {
  const world = ctx.world;
  world.apply({ actuator: 'fan', on: Boolean(on) });
  world.state.fanOn = Boolean(on);
  if (on) world.state.temperature = Math.max(10, world.state.temperature - 12);
  return { fanOn: world.state.fanOn, temperatureNow: world.state.temperature };
};`;

const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args ?? {}) },
});

/** 假模型：每次唤醒只看「本次」的工具消息（不看之前周期留下的历史） */
function createFakeModel(requests) {
  return async (request) => {
    requests.push(request);
    // 只看最后一条 user 之后的工具消息，否则第二个周期起会以为「已经查过了」
    const lastUserIndex = request.messages.map((message) => message.role).lastIndexOf('user');
    const runToolMessages = request.messages
      .slice(lastUserIndex + 1)
      .filter((message) => message.role === 'tool');
    const last = runToolMessages.length ? JSON.parse(runToolMessages[runToolMessages.length - 1].content) : null;

    if (!runToolMessages.length) {
      return {
        message: { role: 'assistant', content: '', tool_calls: [toolCall('c-read', 'read_sensor', {})] },
        usage: { total_tokens: 30 },
      };
    }
    if (last?.temperature > 28 && last?.fanOn !== true) {
      return {
        message: { role: 'assistant', content: '', tool_calls: [toolCall('c-fan', 'set_fan', { on: true })] },
        usage: { total_tokens: 20 },
      };
    }
    return {
      message: { role: 'assistant', content: `温度 ${last?.temperature ?? '未知'}C，风扇 ${last?.fanOn ? '已开' : '关闭'}` },
      usage: { total_tokens: 15 },
    };
  };
}

async function main() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-world-'));
  const root = path.join(base, 'greenhouse');
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  await fs.writeFile(path.join(root, 'tools', 'read_sensor.mjs'), READ_SENSOR, 'utf8');
  await fs.writeFile(path.join(root, 'tools', 'set_fan.mjs'), SET_FAN, 'utf8');

  const world = createWorld({ label: 'greenhouse-1', startedAt: 0, state: { temperature: 32, fanOn: false } });
  const requests = [];
  const harness = await createHarness({
    root,
    seed: 7,
    silent: true,
    disableBuiltins: true,
    tools: ['read_sensor', 'set_fan'],
    world,
    transport: createFakeModel(requests),
  });

  console.log('══ 虚拟时钟实验（B 项）══');
  console.log(`周期数 ${CYCLES}，每周期推进 ${WAKE_INTERVAL_MS / 3600000} 小时；种植逻辑在本脚本里`);
  console.log('');
  console.log('周期  虚拟时刻      真实耗时   工具序列                          周期末温度');
  console.log('─'.repeat(86));

  for (let cycle = 1; cycle <= CYCLES; cycle += 1) {
    const result = await harness.run(`第 ${cycle} 次唤醒：检查温室温度并按需通风`);
    const sequence = result.toolCalls.map((call) => call.tool).join(' → ') || '（未调用）';
    console.log(
      `${String(cycle).padStart(3)}   ${String(world.now).padStart(10)}ms  ${String(result.durationMs).padStart(6)}ms   ${sequence.padEnd(32)} ${world.state.temperature}C`,
    );
    // 定时干预：周期之间升温（模拟日晒），并推进虚拟时钟
    world.state.temperature += 10;
    world.advance(WAKE_INTERVAL_MS);
  }

  console.log('');
  console.log(`真实状态：${JSON.stringify(world.state)}`);
  console.log(`传感器读数 ${world.observations.length} 条，执行器动作 ${world.actions.length} 条（分开记）`);
  console.log(`虚拟时钟结束于 ${world.now}ms（${(world.now / 3600000).toFixed(1)} 小时），真实耗时与它无关`);
  console.log(`轨迹：${harness.trace.file}`);
  await harness.close();

  const snap = harness.snapshot();
  console.log(`快照虚拟时间：${snap.virtualTime.now}ms，状态快照可落盘`);
  await fs.rm(base, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(`[world] 运行失败：${err?.stack ?? err}`);
  process.exitCode = 1;
});

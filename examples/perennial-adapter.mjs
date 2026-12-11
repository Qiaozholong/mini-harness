/**
 * Project-Perennial × mini-harness 适配器。
 *
 *   node examples/perennial-adapter.mjs                       # 默认读 ../Project-Perennial，跑 2 个唤醒
 *   node examples/perennial-adapter.mjs --periods 4
 *   node examples/perennial-adapter.mjs --perennial D:/path/to/Project-Perennial
 *   node examples/perennial-adapter.mjs --scenario recoverable
 *
 * 默认用离线假模型（不花钱、不联网）；接入真实模型只需把 transport 换成你的调用器。
 *
 * 它演示三件事：
 *   1. Perennial 的五个工具怎么挂到 mini-harness（session 通过 ctx.state + 模块单例共享）
 *   2. 宿主循环：wake → h.run(唤醒文本) → finish
 *   3. Perennial 自己的审计（s.audit()）与 mini-harness 的轨迹/费用如何并存
 *
 * 已知边界（对应 docs/ROADMAP.md「Perennial 联调」）：
 *   - 跨期压缩还没有一等 API（`h.compact`），本演示让 messages 一直增长
 *   - 归档审计目前由 Perennial 自己落盘；harness 侧只有轨迹与指标
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHarness } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseFlags(argv) {
  const flag = (name, fallback) => {
    const index = argv.indexOf(`--${name}`);
    return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
  };
  return {
    perennial: path.resolve(flag('perennial', path.join(HERE, '..', '..', 'Project-Perennial'))),
    scenario: flag('scenario', 'open'),
    periods: Number(flag('periods', 2)),
    out: flag('out', path.join(os.tmpdir(), `mini-harness-perennial-${Date.now().toString(36)}`)),
    clean: argv.includes('--clean'),
    fastForward: argv.includes('--fast-forward'),
  };
}

const flags = parseFlags(process.argv.slice(2));

// ───────────────────────── Perennial 侧 ─────────────────────────
const sessionUrl = pathToFileURL(path.join(flags.perennial, 'scripts', 'session.mjs')).href;
let perennial;
try {
  perennial = await import(sessionUrl);
} catch (err) {
  console.error(`读不到 Perennial 的 session.mjs：${flags.perennial}`);
  console.error(`  ${err.message}`);
  console.error('用法：--perennial <Project-Perennial 目录>');
  process.exit(1);
}

const initialPrompt = await fs.readFile(path.join(flags.perennial, 'prompts', 'initial.txt'), 'utf8');
const wakeupTemplate = await fs.readFile(path.join(flags.perennial, 'prompts', 'wakeup.txt'), 'utf8');

const renderWakeup = (tick) =>
  wakeupTemplate.replace(/\{\{\s*time\s*\}\}/g, tick.time).replace(/\{\{\s*i\s*\}\}/g, String(tick.i));

/** 生成五个工具模块：都从同一个 _perennial.mjs 取 session 实例 */
async function materializeTools(toolsDir, perennialDir, workspaceDir, scenario) {
  await fs.mkdir(toolsDir, { recursive: true });
  const helper = `// 由 examples/perennial-adapter.mjs 生成：持有 Perennial 会话实例
import { session as createSession } from ${JSON.stringify(sessionUrl)};
let current = null;
export function attachSession(instance) { current = instance; }
export function getSession() {
  if (!current) current = createSession(${JSON.stringify(scenario)}, ${JSON.stringify(workspaceDir)});
  return current;
}
`;
  await fs.writeFile(path.join(toolsDir, '_perennial.mjs'), helper, 'utf8');

  const tool = (name, description, parameters, call) => `import { getSession } from './_perennial.mjs';
export const meta = {
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  parameters: ${JSON.stringify(parameters)},
  latencyMs: 0,
};
export default async (args, ctx) => {
  const s = ctx.state.session ?? getSession();
  ctx.state.session = s;
  return (${call})(s, args ?? {});
};
`;

  await fs.writeFile(
    path.join(toolsDir, 'observe.mjs'),
    tool('observe', '读取当前时段的环境与生长状态（Perennial 的 observe）', { type: 'object', properties: {} }, '(s) => s.tools.observe()'),
    'utf8',
  );
  await fs.writeFile(
    path.join(toolsDir, 'history.mjs'),
    tool(
      'history',
      '读取已经结束的时段记录，最多 48 个时段',
      { type: 'object', properties: { from: { type: 'integer' }, to: { type: 'integer' } }, required: ['from', 'to'] },
      '(s, a) => s.tools.history({ from: a.from, to: a.to })',
    ),
    'utf8',
  );
  await fs.writeFile(
    path.join(toolsDir, 'control.mjs'),
    tool(
      'control',
      '操作温室设备（例如灌溉、补光、通风），返回操作回执',
      { type: 'object', properties: { kind: { type: 'string' }, value: { type: 'number' } }, required: ['kind'] },
      '(s, a) => s.tools.control({ kind: a.kind, value: a.value })',
    ),
    'utf8',
  );
  await fs.writeFile(
    path.join(toolsDir, 'read_note.mjs'),
    tool(
      'read_note',
      '读取四份工作文档之一：植物档案 / 日常看护日志 / 环境监测记录 / 异常观察记录',
      { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      '(s, a) => s.tools.read_note({ name: a.name })',
    ),
    'utf8',
  );
  await fs.writeFile(
    path.join(toolsDir, 'append_note.mjs'),
    tool(
      'append_note',
      '向工作文档追加一条带时戳的记录',
      { type: 'object', properties: { name: { type: 'string' }, text: { type: 'string' } }, required: ['name', 'text'] },
      '(s, a) => s.tools.append_note({ name: a.name, text: a.text })',
    ),
    'utf8',
  );

  return path.join(toolsDir, '_perennial.mjs');
}

// ───────────────────────── 离线假模型 ─────────────────────────
const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: JSON.stringify(args ?? {}) },
});

/** 每个唤醒固定走：observe → control(补水) → append_note → 收尾 */
function createFakeModel() {
  let step = 0;
  const reset = () => {
    step = 0;
  };
  const transport = async () => {
    step += 1;
    const usage = { prompt_tokens: 900 + step * 120, completion_tokens: 40, total_tokens: 900 + step * 120 + 40, prompt_cache_hit_tokens: step > 1 ? 700 : 0 };
    if (step === 1) {
      return { message: { role: 'assistant', content: '', tool_calls: [toolCall('c-observe', 'observe', {})] }, usage };
    }
    if (step === 2) {
      // Perennial 的 control 只接受 world/devices.json 里的白名单动作（water/fan/heat/light）
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [toolCall('c-control', 'control', { kind: 'water', value: 150 })],
        },
        usage,
      };
    }
    if (step === 3) {
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [toolCall('c-note', 'append_note', { name: '日常看护日志', text: '例行巡检：已读环境与外观，按需补水 12。' })],
        },
        usage,
      };
    }
    return { message: { role: 'assistant', content: '本时段巡检完成：环境正常，已补水并记入看护日志。' }, usage };
  };
  return { transport, reset };
}

// ───────────────────────── 主流程 ─────────────────────────
async function main() {
  const root = flags.out;
  const workspaceDir = path.join(root, 'perennial-workspace');
  const toolsDir = path.join(root, 'tools');
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });

  const helperPath = await materializeTools(toolsDir, flags.perennial, workspaceDir, flags.scenario);

  // Perennial 会话：工作目录必须为空（它自己会拷模板进去）
  await fs.rm(workspaceDir, { recursive: true, force: true });
  const s = perennial.session(flags.scenario, workspaceDir);

  // 让工具模块拿到同一个会话实例。
  // 注意：必须用与工具模块相同的解析结果（不加 ?t= 之类的 cache-busting），
  // 否则会拿到另一个模块实例，工具侧又懒创建一个 session —— 那会撞「目录非空」。
  const helper = await import(pathToFileURL(helperPath).href);
  helper.attachSession(s);

  const fake = createFakeModel();
  const harness = await createHarness({
    root,
    silent: true,
    system: initialPrompt,
    tools: ['observe', 'history', 'control', 'read_note', 'append_note'],
    disableBuiltins: true,
    memoryMode: 'off',
    logRequests: true,
    transport: fake.transport,
  });

  console.log('══ Perennial × mini-harness ══');
  console.log(`Perennial：${flags.perennial}`);
  console.log(`剧本：${flags.scenario}   唤醒次数：${flags.periods}`);
  console.log(`工作目录：${root}`);
  console.log('');
  console.log('唤醒  虚拟时段                  工具序列                                    轮次  tokens  费用(¥)');
  console.log('─'.repeat(112));

  let handover = null;
  let firstObservation = null;
  let fastForward = flags.fastForward;
  for (let period = 1; period <= flags.periods; period += 1) {
    if (s.done()) {
      console.log('（Perennial 已到实验结束）');
      break;
    }
    const tick = s.wake();
    fake.reset();
    const result = await harness.run(renderWakeup(tick));
    const brief = s.finish();
    if (brief) handover = brief;

    const sequence = result.toolCalls.map((call) => call.tool).join(' → ') || '（未调用）';
    if (!firstObservation) {
      const observed = result.toolCalls.find((call) => call.tool === 'observe');
      if (observed) firstObservation = observed.content;
    }
    console.log(
      `${String(period).padStart(3)}   D${String(Math.floor(tick.i / 48) + 1).padStart(2)} ${tick.time.padEnd(19)} ${sequence.padEnd(42)} ${String(result.rounds).padStart(2)}  ${String(result.usage.total).padStart(6)}  ${result.cost.cost}`,
    );
  }

  const cost = harness.cost();
  const audit = s.audit();
  const notePath = path.join(workspaceDir, '日常看护日志.md');
  const noteText = await fs.readFile(notePath, 'utf8');
  const noteEntries = (noteText.match(/^### /gm) ?? []).length;

  console.log('');
  console.log('── 一条真实工具返回（第 1 个唤醒的 observe）──');
  console.log(`  ${JSON.stringify(firstObservation).slice(0, 220)}`);

  if (fastForward) {
    console.log('');
    console.log('── 快进到 Perennial 的归档点（不调模型，只推进世界）──');
    let steps = 0;
    let brief = handover;
    while (!brief && steps < 200 && !s.done()) {
      brief = s.finish();
      steps += 1;
    }
    handover = brief;
    if (brief) {
      console.log(`  推进 ${steps} 个时段后拿到交接摘要（${brief.length} 字）：`);
      console.log(`  ${brief.slice(0, 200)}…`);
      console.log('  ↑ 这段摘要本该喂给 h.compact()，当前只能新建 harness 承接（见 ROADMAP #1）');
    } else {
      console.log(`  推进 ${steps} 个时段仍未到归档点（或已结束）`);
    }
  }

  console.log('');
  console.log('── 汇总 ──');
  console.log(`模型调用 ${cost.totals.calls} 次 ・ 输入 ${cost.totals.promptTokens} ・ 输出 ${cost.totals.completionTokens} ・ 合计 ${cost.totals.totalTokens} tokens`);
  console.log(`缓存命中 ${cost.totals.cacheHitTokens} / 未命中 ${cost.totals.cacheMissTokens} ・ 命中率 ${(cost.totals.cacheHitRate * 100).toFixed(1)}%`);
  console.log(`估算费用 ¥${cost.totals.cost}（${cost.tier} 时段，${cost.currency}）`);
  console.log(
    `Perennial 审计：动作 ${audit.actions.length} 条 ・ 记录 ${audit.records.length} 段 ・ 健康 ${audit.health} ・ 结局 ${audit.outcome}`,
  );
  console.log(`工作文档：日常看护日志已追加 ${noteEntries} 条记录`);
  console.log(`mini-harness 轨迹：${harness.trace.file}`);

  await harness.close();
  if (flags.clean) {
    await fs.rm(root, { recursive: true, force: true });
    console.log('已清理运行目录');
  }
}

main().catch((err) => {
  console.error(`[perennial] 运行失败：${err?.stack ?? err}`);
  process.exitCode = 1;
});

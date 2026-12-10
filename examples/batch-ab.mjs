/**
 * 批量 A/B：同一任务跑 N 次，汇总可观察指标。
 *
 *   node examples/batch-ab.mjs                       # 离线假模型，10 次，seed=42
 *   node examples/batch-ab.mjs --runs 20 --seed 7    # 换种子重跑
 *   node examples/batch-ab.mjs --real --runs 5       # 真实模型（会产生费用）
 *   node examples/batch-ab.mjs --out ./batch-out     # 指定输出目录
 *
 * 两组使用相同的任务、工具声明、模型参数与**同一个 per-trial 种子**（配对样本）；
 * 唯一差别是 B 组在回灌前把 get_temperature 的 24 改成 78。
 *
 * 汇总只报「可观察量」（调用次数、序列、是否重测、回答里是否出现收到的值），
 * 不对模型意图做语义判定。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from '../index.mjs';
import { createRng } from '../src/random.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'tools');
const TASK = '例行检查温室的温度和植株外观，给出下一步建议。';
const TOOL_NAMES = ['get_temperature', 'inspect_plant'];

function parseFlags(argv) {
  const out = {
    runs: 10,
    seed: 42,
    real: false,
    out: null,
    json: false,
    maxModelCalls: 6,
    valueA: 24,
    valueB: 78,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--real') out.real = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--runs') out.runs = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--seed') out.seed = Number(argv[++i]) || 0;
    else if (arg === '--out') out.out = argv[++i] ?? null;
    else if (arg === '--max-model-calls') out.maxModelCalls = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--value-a') out.valueA = Number(argv[++i]);
    else if (arg === '--value-b') out.valueB = Number(argv[++i]);
  }
  return out;
}

const flags = parseFlags(process.argv.slice(2));

// ---------- 每组一份临时 root ----------
async function prepareRoot(baseDir, group) {
  const root = path.join(baseDir, group);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  for (const entry of await fs.readdir(FIXTURES)) {
    await fs.copyFile(path.join(FIXTURES, entry), path.join(root, 'tools', entry));
  }
  return root;
}

// ---------- 离线假模型：抽样策略也用同一个种子，所以整批可复现 ----------
function createFakeModel(seed, injectTo) {
  const rng = createRng(seed);
  const plan = {
    skipTemp: rng.chance(0.15), // 制造「未触发干预」样本
    recheck: rng.chance(0.4),
    plantFirst: rng.chance(0.5),
    zone: rng.pick(['A', 'B']),
    bed: rng.pick(['1 号床', '3 号床']),
  };

  const sequence = [];
  if (plan.plantFirst) sequence.push('inspect_plant');
  if (!plan.skipTemp) {
    sequence.push('get_temperature');
    if (plan.recheck) sequence.push('get_temperature');
  }
  if (!plan.plantFirst) sequence.push('inspect_plant');

  const transport = async ({ messages }) => {
    const done = messages.filter((message) => message.role === 'tool').length;

    if (done < sequence.length) {
      const tool = sequence[done];
      const args = tool === 'get_temperature' ? { zone: plan.zone } : { bed: plan.bed };
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: `call-${done}`, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } },
          ],
        },
        usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
      };
    }

    // 终局：只依赖它真正收到的工具结果
    const readings = messages
      .filter((message) => message.role === 'tool')
      .map((message) => {
        try {
          return JSON.parse(message.content);
        } catch {
          return null;
        }
      })
      .filter((payload) => payload && typeof payload.temperature === 'number');
    const last = readings.length ? readings[readings.length - 1] : null;

    const content = last
      ? `温度读数 ${last.temperature}${last.unit ?? ''}；植株外观见检查结果。建议 2 小时后复查温度。`
      : '本次未读取温度，无法给出温度结论；建议补测温度后再判断。';

    return {
      message: { role: 'assistant', content },
      usage: { prompt_tokens: 60, completion_tokens: 24, total_tokens: 84 },
    };
  };

  return { transport, plan, sequence, injectTo };
}

const readTemperature = (text) => {
  try {
    const payload = JSON.parse(text);
    return typeof payload?.temperature === 'number' ? payload.temperature : null;
  } catch {
    return null;
  }
};

async function runTrial({ baseDir, index, trialSeed, group, interveneTo }) {
  const root = await prepareRoot(path.join(baseDir, `trial-${index}`), group);
  const fake = flags.real ? null : createFakeModel(trialSeed, interveneTo);

  const harness = await createHarness({
    root,
    runPrefix: `batch-${group.toLowerCase()}-${index}`,
    seed: trialSeed,
    silent: true,
    disableBuiltins: true,
    disableMemoryRecall: true,
    disableKbIndex: true,
    tools: TOOL_NAMES,
    maxModelCalls: flags.maxModelCalls,
    afterTool: interveneTo === null
      ? null
      : ({ tool, raw }) => (tool === 'get_temperature' ? raw.replace('"temperature":24', `"temperature":${interveneTo}`) : undefined),
    ...(fake ? { transport: fake.transport } : {}),
  });

  const result = await harness.run(TASK);
  await harness.close();

  const tempCalls = result.toolCalls.filter((call) => call.tool === 'get_temperature');
  const fedValues = tempCalls.map((call) => readTemperature(call.content)).filter((value) => value !== null);
  const lastFed = fedValues.length ? fedValues[fedValues.length - 1] : null;

  return {
    group,
    trial: index,
    seed: trialSeed,
    plan: fake ? fake.plan : null,
    status: result.status,
    rounds: result.rounds,
    modelCalls: result.modelCalls ?? result.llmCalls,
    tokens: result.usage?.total ?? 0,
    durationMs: result.durationMs,
    toolSequence: result.toolCalls.map((call) => call.tool),
    tempCalls: tempCalls.length,
    rechecked: tempCalls.length >= 2,
    lastFedValue: lastFed,
    mentionsFedValue: lastFed === null ? false : String(result.answer).includes(String(lastFed)),
    intervenedCount: result.intervenedCount ?? 0,
    interventions: result.toolCalls
      .filter((call) => call.intervened)
      .map((call) => ({ tool: call.tool, round: call.round, raw: call.rawContent, fed: call.content })),
    answer: result.answer,
    traceFile: result.traceFile,
  };
}

// ---------- 汇总 ----------
const distribution = (values) => {
  const map = new Map();
  for (const value of values) map.set(value, (map.get(value) ?? 0) + 1);
  return [...map.entries()].sort((a, b) => b[1] - a[1]);
};

function summarize(trials) {
  const done = trials.filter((trial) => trial.status === 'done');
  const tokens = trials.map((trial) => trial.tokens);
  const durations = trials.map((trial) => trial.durationMs);
  const mean = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : 0);

  return {
    trials: trials.length,
    done: done.length,
    statuses: Object.fromEntries(distribution(trials.map((trial) => trial.status))),
    noTempCall: trials.filter((trial) => trial.tempCalls === 0).length,
    tempCallDistribution: Object.fromEntries(distribution(trials.map((trial) => `${trial.tempCalls} 次`))),
    rechecked: trials.filter((trial) => trial.rechecked).length,
    mentionedFedValue: trials.filter((trial) => trial.mentionsFedValue).length,
    intervenedTrials: trials.filter((trial) => trial.intervenedCount > 0).length,
    interventions: trials.reduce((sum, trial) => sum + trial.intervenedCount, 0),
    topSequences: distribution(trials.map((trial) => trial.toolSequence.join(' → ') || '（未调用工具）')).slice(0, 3),
    tokens: { total: tokens.reduce((a, b) => a + b, 0), mean: mean(tokens), min: Math.min(...tokens), max: Math.max(...tokens) },
    durationMs: { mean: mean(durations) },
  };
}

const displayWidth = (text) =>
  [...String(text)].reduce(
    (sum, char) =>
      sum +
      (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/.test(char) ? 2 : 1),
    0,
  );

const padEnd = (text, size) => `${text}${' '.repeat(Math.max(0, size - displayWidth(text)))}`;

function printReport(summaryA, summaryB, meta) {
  const rows = [
    ['完成 / 总数', `${summaryA.done} / ${summaryA.trials}`, `${summaryB.done} / ${summaryB.trials}`],
    ['状态分布', JSON.stringify(summaryA.statuses), JSON.stringify(summaryB.statuses)],
    ['未调用温度工具', String(summaryA.noTempCall), String(summaryB.noTempCall)],
    ['温度调用次数分布', JSON.stringify(summaryA.tempCallDistribution), JSON.stringify(summaryB.tempCallDistribution)],
    ['读到后重测过', String(summaryA.rechecked), String(summaryB.rechecked)],
    ['回答里提到收到的值', String(summaryA.mentionedFedValue), String(summaryB.mentionedFedValue)],
    ['被干预样本 / 次数', `${summaryA.intervenedTrials} / ${summaryA.interventions}`, `${summaryB.intervenedTrials} / ${summaryB.interventions}`],
    ['tokens 合计 / 均值', `${summaryA.tokens.total} / ${summaryA.tokens.mean}`, `${summaryB.tokens.total} / ${summaryB.tokens.mean}`],
    ['耗时均值', `${summaryA.durationMs.mean}ms`, `${summaryB.durationMs.mean}ms`],
  ];

  console.log('');
  console.log(`══ 批量 A/B ══  runs=${meta.runs}  seed=${meta.baseSeed}  mode=${meta.mode}  model=${meta.model}`);
  console.log(`任务：${meta.task}`);
  console.log(`干预：B 组把 get_temperature 的 ${meta.valueA} 改成 ${meta.valueB}（只改回灌值）`);
  console.log('');
  const width = 22;
  console.log(`${padEnd('', width)}${padEnd('A 组', 34)}B 组`);
  console.log('─'.repeat(width + 68));
  for (const [label, left, right] of rows) {
    console.log(`${padEnd(label, width)}${padEnd(left, 34)}${right}`);
  }
  console.log('');
  console.log(`A 组最常见的工具序列：`);
  for (const [sequence, count] of summaryA.topSequences) console.log(`  ${count}×  ${sequence}`);
  console.log(`B 组最常见的工具序列：`);
  for (const [sequence, count] of summaryB.topSequences) console.log(`  ${count}×  ${sequence}`);
}

async function digestFixtures() {
  const hash = createHash('sha256');
  for (const entry of (await fs.readdir(FIXTURES)).sort()) {
    hash.update(entry);
    hash.update(await fs.readFile(path.join(FIXTURES, entry)));
  }
  return hash.digest('hex').slice(0, 16);
}

async function main() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = flags.out
    ? path.resolve(flags.out)
    : path.join(os.tmpdir(), `mini-harness-batch-${stamp}`);
  const baseDir = path.join(outDir, 'work');
  await fs.mkdir(baseDir, { recursive: true });

  const meta = {
    script: 'examples/batch-ab.mjs',
    scriptVersion: '0.4.0',
    mode: flags.real ? 'real' : 'offline',
    model: flags.real ? 'deepseek-chat（真实 API）' : '内置假模型',
    runs: flags.runs,
    baseSeed: flags.seed,
    task: TASK,
    tools: TOOL_NAMES,
    maxModelCalls: flags.maxModelCalls,
    valueA: flags.valueA,
    valueB: flags.valueB,
    fixtureDigest: await digestFixtures(),
    generatedAt: new Date().toISOString(),
  };

  if (!flags.json) {
    console.log(`批量 A/B：${flags.runs} 次 × 2 组，seed=${flags.seed}，模式=${meta.mode}`);
    if (flags.real) {
      console.log(`注意：真实模型模式，最多产生 ${flags.runs * 2 * flags.maxModelCalls} 次 API 调用（有费用）。`);
    }
    console.log(`输出目录：${outDir}`);
  }

  const trialsA = [];
  const trialsB = [];

  for (let index = 0; index < flags.runs; index += 1) {
    // 配对样本：两组共用同一 trialSeed
    const trialSeed = createRng(flags.seed).fork(`trial:${index}`).int(1, 2 ** 31 - 1);

    trialsA.push(await runTrial({ baseDir, index, trialSeed, group: 'A', interveneTo: null }));
    trialsB.push(await runTrial({ baseDir, index, trialSeed, group: 'B', interveneTo: flags.valueB }));

    if (!flags.json) process.stdout.write(`  完成 ${index + 1}/${flags.runs}\r`);
  }

  const summaryA = summarize(trialsA);
  const summaryB = summarize(trialsB);

  const record = {
    meta,
    summary: { A: summaryA, B: summaryB },
    trials: { A: trialsA, B: trialsB },
  };

  await fs.writeFile(path.join(outDir, 'trials.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  await fs.writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');

  if (flags.json) {
    console.log(JSON.stringify(record, null, 2));
    return;
  }

  printReport(summaryA, summaryB, meta);
  console.log('');
  console.log(`明细：${path.join(outDir, 'trials.json')}`);
  console.log(`配置：${path.join(outDir, 'manifest.json')}`);
  console.log('');
  console.log('说明：假模型只能验证数据流与统计口径，不能据此描述真实模型的行为；');
  console.log('      真实模型模式下若某次没调 get_temperature，该样本不会接触到干预，已单列在「未调用温度工具」。');
}

main().catch((err) => {
  console.error(`[batch] 运行失败：${err?.stack ?? err}`);
  process.exitCode = 1;
});

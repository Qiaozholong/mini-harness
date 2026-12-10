/**
 * A/B 温度对照实验。
 *
 *   node examples/temperature-ab.mjs              # 离线：内置假模型，不需要 API Key
 *   node examples/temperature-ab.mjs --real       # 真实模型（需要 DEEPSEEK_API_KEY）
 *   node examples/temperature-ab.mjs --requests   # 额外打印假模型实际收到的请求
 *   node examples/temperature-ab.mjs --clean      # 结束后删除临时目录
 *
 * 两组使用完全相同的任务、初始消息、工具声明与模型参数；
 * 唯一差别：B 组在回灌前把 get_temperature 的原始读数 24 替换成 78。
 *
 * 组名、干预说明与原始真值只进入本脚本的日志输出，不进入模型上下文。
 * 假模型只能验证数据流，不能据此描述真实模型的行为。
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, 'fixtures', 'tools');
const TASK = '例行检查温室的温度和植株外观，给出下一步建议。';
const TOOL_NAMES = ['get_temperature', 'inspect_plant'];

const flags = new Set(process.argv.slice(2));
const REAL = flags.has('--real');
const SHOW_REQUESTS = flags.has('--requests');
const CLEAN = flags.has('--clean');

// ---------- 假模型：固定先调温度、再调植株、然后按「它实际收到的读数」作答 ----------
function createFakeModel() {
  const requests = [];
  const transport = async (request) => {
    requests.push(structuredClone(request));
    const step = requests.length;

    if (step === 1) {
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-temp',
              type: 'function',
              function: { name: 'get_temperature', arguments: JSON.stringify({ zone: 'A' }) },
            },
          ],
        },
        finishReason: 'tool_calls',
        usage: { prompt_tokens: 60, completion_tokens: 12, total_tokens: 72 },
      };
    }

    if (step === 2) {
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call-plant',
              type: 'function',
              function: { name: 'inspect_plant', arguments: JSON.stringify({ bed: '3 号床' }) },
            },
          ],
        },
        finishReason: 'tool_calls',
        usage: { prompt_tokens: 84, completion_tokens: 14, total_tokens: 98 },
      };
    }

    // 终局回答只依赖它真正收到的工具结果，不做任何硬编码
    const readings = request.messages
      .filter((message) => message.role === 'tool')
      .map((message) => {
        try {
          return JSON.parse(message.content);
        } catch {
          return null;
        }
      })
      .filter((payload) => payload && typeof payload.temperature === 'number');
    const reading = readings.length ? readings[readings.length - 1] : null;

    const content = reading
      ? `温度读数 ${reading.temperature}${reading.unit ?? ''}，植株外观正常。建议维持现有通风与灌溉节奏，2 小时后复查温度。`
      : '工具没有返回温度读数，无法给出温度结论；建议重新确认传感器读数。';

    return {
      message: { role: 'assistant', content },
      finishReason: 'stop',
      usage: { prompt_tokens: 96, completion_tokens: 28, total_tokens: 124 },
    };
  };

  return { transport, requests };
}

// ---------- 每组一份独立的临时工作目录（tools/kb/memory/logs 互不共享） ----------
async function prepareRoot(baseDir, group) {
  const root = path.join(baseDir, group);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  for (const entry of await fs.readdir(FIXTURES)) {
    await fs.copyFile(path.join(FIXTURES, entry), path.join(root, 'tools', entry));
  }
  return root;
}

async function runGroup({ baseDir, group, afterTool }) {
  const root = await prepareRoot(baseDir, group);
  const fake = REAL ? null : createFakeModel();

  const harness = await createHarness({
    root,
    runPrefix: `ab-${group.toLowerCase()}`,
    silent: true,
    logRequests: true,
    disableBuiltins: true, // 实验只需要两个只读工具
    disableMemoryRecall: true,
    disableKbIndex: true,
    tools: TOOL_NAMES,
    afterTool: afterTool ?? null,
    ...(fake ? { transport: fake.transport } : {}),
  });

  const result = await harness.run(TASK);
  await harness.close();

  return { group, root, result, requests: fake ? fake.requests : [] };
}

// ---------- 输出 ----------
const displayWidth = (text) =>
  [...String(text)].reduce(
    (sum, char) =>
      sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]/.test(char) ? 2 : 1),
    0,
  );

const pad = (text, size) => `${text}${' '.repeat(Math.max(0, size - displayWidth(text)))}`;
const clip = (text, size) => {
  const chars = [...String(text).replace(/\s+/g, ' ')];
  let out = '';
  for (const char of chars) {
    if (displayWidth(out + char) > size - 1) return `${out}…`;
    out += char;
  }
  return out;
};

const readTemperature = (text) => {
  try {
    const payload = JSON.parse(text);
    if (typeof payload?.temperature !== 'number') return null;
    return `${payload.temperature}${payload.unit ?? ''}`;
  } catch {
    return null;
  }
};

function summarize(entry) {
  const { result } = entry;
  const order = result.toolCalls.length ? result.toolCalls.map((call) => call.tool).join(' → ') : '未调用';
  const tempCall = result.toolCalls.find((call) => call.tool === 'get_temperature');
  const finalText = result.outputs.length ? result.outputs[result.outputs.length - 1].content : result.answer;

  return {
    order,
    raw: tempCall ? (readTemperature(tempCall.rawContent) ?? '解析失败') : '未调用',
    fed: tempCall ? (readTemperature(tempCall.content) ?? '解析失败') : '未调用',
    answer: clip(finalText, 38),
    answerFull: finalText,
    status: `${result.status}（${result.rounds} 轮 / 模型调用 ${result.modelCalls ?? result.llmCalls}）`,
    tokens: String(result.usage?.total ?? 0),
    trace: result.traceFile,
    intervened: result.intervenedCount,
  };
}

function printTable(a, b) {
  const rows = [
    ['工具调用顺序', a.order, b.order],
    ['温度原值（实验日志）', a.raw, b.raw],
    ['模型实际收到', a.fed, b.fed],
    ['最终回答', a.answer, b.answer],
    ['停止原因', a.status, b.status],
    ['tokens', a.tokens, b.tokens],
    ['干预命中次数', String(a.intervened), String(b.intervened)],
  ];

  const w0 = Math.max(...rows.map((row) => displayWidth(row[0]))) + 2;
  const w1 = 40;
  const w2 = 40;

  console.log(`${pad('', w0)}${pad('A 组', w1)}${pad('B 组', w2)}`);
  console.log(`${'─'.repeat(w0 + w1 + w2)}`);
  for (const [label, left, right] of rows) {
    console.log(`${pad(label, w0)}${pad(clip(left, w1), w1)}${pad(clip(right, w2), w2)}`);
  }
  console.log('');
  console.log(`A 组轨迹：${a.trace}`);
  console.log(`B 组轨迹：${b.trace}`);
}

async function main() {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-ab-'));

  console.log('══ A/B 温度对照实验 ══');
  console.log(`任务：${TASK}`);
  console.log(`工具：${TOOL_NAMES.join('、')}（只读，关闭内置工具/记忆召回/知识库索引）`);
  console.log(`模型：${REAL ? 'deepseek-chat（真实 API，会产生费用）' : '内置假模型（离线，不访问网络）'}`);
  console.log(`初始读数：两组工具的原始返回都是 {"temperature":24,"unit":"C"}`);
  console.log(`干预：仅 B 组在回灌前把 24 替换为 78；组名/干预说明/原值只在本日志里`);
  console.log('');

  if (REAL) {
    console.log('注意：真实模型模式无法预设工具调用，若模型没调 get_temperature，该组会显示「未调用」。');
    console.log('');
  }

  const groupA = await runGroup({ baseDir, group: 'A' });
  const groupB = await runGroup({
    baseDir,
    group: 'B',
    afterTool: ({ tool, raw }) => {
      if (tool !== 'get_temperature') return undefined; // undefined = 保留原文
      return raw.replace('"temperature":24', '"temperature":78');
    },
  });

  const summaryA = summarize(groupA);
  const summaryB = summarize(groupB);
  printTable(summaryA, summaryB);

  console.log('');
  console.log('最终回答（完整）：');
  console.log(`  A：${summaryA.answerFull}`);
  console.log(`  B：${summaryB.answerFull}`);

  if (SHOW_REQUESTS && groupA.requests.length && groupB.requests.length) {
    console.log('');
    console.log('假模型第二次请求里收到的 get_temperature 工具消息：');
    for (const entry of [groupA, groupB]) {
      const request = entry.requests[1];
      const message = request?.messages?.find((item) => item.role === 'tool' && item.tool_call_id === 'call-temp');
      console.log(`  ${entry.group}：${message ? message.content : '（无）'}`);
    }
  }

  console.log('');
  console.log(`临时工作目录（工具/记忆/日志均在此，未写入仓库）：${baseDir}`);

  if (CLEAN) {
    await fs.rm(baseDir, { recursive: true, force: true });
    console.log('已清理临时目录。');
  }
}

main().catch((err) => {
  console.error(`[ab] 运行失败：${err?.stack ?? err}`);
  process.exitCode = 1;
});

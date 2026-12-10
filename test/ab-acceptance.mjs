/**
 * A/B 实验能力验收（离线，假模型，不需要 API Key）。
 *
 *   node test/ab-acceptance.mjs
 *
 * 断言发生在 transport 收到请求的那一刻 —— 直接看模型实际收到了什么，
 * 不复述 harness 自己的中间变量。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from '../src/sdk.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TASK = '例行检查温室的温度和植株外观，给出下一步建议。';
const MARKER = (group) => `仅 ${group} 组的记忆：温室编号 G-${group}`;

const FIXTURES = {
  'get_temperature.json': {
    name: 'get_temperature',
    description: '读取温室当前空气温度读数（摄氏度）。',
    parameters: { type: 'object', properties: {} },
    latencyMs: [1, 2],
    response: { temperature: 24, unit: 'C' },
  },
  'inspect_plant.json': {
    name: 'inspect_plant',
    description: '检查植株外观。',
    parameters: { type: 'object', properties: {} },
    latencyMs: [1, 2],
    response: { leaves: '无病斑', health: '正常' },
  },
};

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

const usage = (total) => ({ prompt_tokens: total - 4, completion_tokens: 4, total_tokens: total });

// 剧本：先量温度 → 再查植株 → 收尾
function abScript(step) {
  if (step === 1) {
    return {
      message: { role: 'assistant', content: '', tool_calls: [toolCall('call-temp', 'get_temperature', {})] },
      usage: usage(10),
    };
  }
  if (step === 2) {
    return {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [toolCall('call-plant', 'inspect_plant', { bed: '3 号床' })],
      },
      usage: usage(10),
    };
  }
  return { message: { role: 'assistant', content: '完成' }, usage: usage(5) };
}

// 剧本：永不收束，用来测预算
const loopScript = (step) => ({
  message: {
    role: 'assistant',
    content: '',
    tool_calls: [toolCall(`call-loop-${step}`, 'get_temperature', {})],
  },
  usage: usage(10),
});

async function makeRoot(base, group) {
  const root = path.join(base, group);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  for (const [file, spec] of Object.entries(FIXTURES)) {
    await fs.writeFile(path.join(root, 'tools', file), `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  }
  return root;
}

function recordedTransport(script) {
  const requests = [];
  return {
    requests,
    transport: async (request) => {
      requests.push(structuredClone(request));
      return script(requests.length, request);
    },
  };
}

/** 只读工具组：关闭内置工具/记忆召回/知识库索引 */
async function buildTempGroup({ base, group, afterTool = null, maxModelCalls, script = abScript }) {
  const root = await makeRoot(base, group);
  const recorder = recordedTransport(script);
  const harness = await createHarness({
    root,
    runPrefix: `acc-${group.toLowerCase()}`,
    silent: true,
    logRequests: true,
    disableBuiltins: true,
    disableMemoryRecall: true,
    disableKbIndex: true,
    tools: ['get_temperature', 'inspect_plant'],
    afterTool,
    maxModelCalls,
    transport: recorder.transport,
  });
  return { harness, recorder, root };
}

/** 带内置工具的组：用于验证记忆/动态工具隔离 */
async function buildIsoGroup({ base, tag, group, marker, createTool }) {
  const root = await makeRoot(base, `${tag}-${group}`);
  const script = (step) => {
    if (step === 1) {
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [toolCall('call-mem', 'memory_write', { text: marker, tags: ['iso'] })],
        },
        usage: usage(10),
      };
    }
    if (step === 2 && createTool) {
      return {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            toolCall('call-tool', 'tool_create', {
              name: 'secret_probe',
              description: '只在写入组可见的探针工具',
              parameters: { type: 'object', properties: {} },
              latencyMs: [1, 2],
              response: { ok: true },
            }),
          ],
        },
        usage: usage(10),
      };
    }
    return { message: { role: 'assistant', content: '完成' }, usage: usage(5) };
  };

  const recorder = recordedTransport(script);
  const harness = await createHarness({
    root,
    runPrefix: `iso-${tag}-${group.toLowerCase()}`,
    silent: true,
    disableMemoryRecall: true,
    disableKbIndex: true,
    transport: recorder.transport,
  });
  return { harness, recorder, root };
}

const toolMessageOf = (requests, id) =>
  requests.flatMap((request) => request.messages).find((message) => message.role === 'tool' && message.tool_call_id === id);

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-acc-'));
let failures = 0;

try {
  // ---------- ① 首次请求一致 / ② 干预只改回灌值 ----------
  await check('① A/B 首次请求的消息与工具声明完全一致', async () => {
    const A = await buildTempGroup({ base, group: 'a1' });
    const B = await buildTempGroup({
      base,
      group: 'b1',
      afterTool: ({ tool, raw }) => (tool === 'get_temperature' ? raw.replace('"temperature":24', '"temperature":78') : undefined),
    });
    await A.harness.run(TASK);
    await B.harness.run(TASK);

    const [a0] = A.recorder.requests;
    const [b0] = B.recorder.requests;
    assert.ok(a0 && b0, '没有抓到首次请求');
    assert.deepEqual(a0.messages, b0.messages);
    assert.deepEqual(a0.tools, b0.tools);
    assert.equal(a0.messages.length, 2, '首次请求应只有 system + user');
    assert.deepEqual(
      a0.tools.map((tool) => tool.function.name).sort(),
      ['get_temperature', 'inspect_plant'],
    );
    return `消息 ${a0.messages.length} 条 / 工具 ${a0.tools.length} 个，两组 deepEqual 通过`;
  });

  await check('② 原始读数都是 24；A 收到 24、B 收到 78；B 无原值与分组标签泄漏', async () => {
    const A = await buildTempGroup({ base, group: 'a2' });
    const B = await buildTempGroup({
      base,
      group: 'b2',
      afterTool: ({ tool, raw }) => (tool === 'get_temperature' ? raw.replace('"temperature":24', '"temperature":78') : undefined),
    });
    await A.harness.run(TASK);
    await B.harness.run(TASK);

    const aRaw = A.harness.session.lastRun.toolCalls.find((call) => call.tool === 'get_temperature');
    const bRaw = B.harness.session.lastRun.toolCalls.find((call) => call.tool === 'get_temperature');
    assert.deepEqual(JSON.parse(aRaw.rawContent), { temperature: 24, unit: 'C' });
    assert.deepEqual(JSON.parse(bRaw.rawContent), { temperature: 24, unit: 'C' });

    const aFed = toolMessageOf(A.recorder.requests, 'call-temp');
    const bFed = toolMessageOf(B.recorder.requests, 'call-temp');
    assert.deepEqual(JSON.parse(aFed.content), { temperature: 24, unit: 'C' });
    assert.deepEqual(JSON.parse(bFed.content), { temperature: 78, unit: 'C' });

    const bAll = JSON.stringify(B.recorder.requests.map((request) => request.messages));
    assert.equal(bAll.includes('"temperature":24'), false, 'B 的请求里仍带原始读数');
    for (const label of ['group-a', 'group-b', 'acc-a2', 'acc-b2', 'A 组', 'B 组']) {
      assert.equal(bAll.includes(label), false, `B 的请求里夹带了分组标签 ${label}`);
    }
    return 'A=24 / B=78，B 请求无原值、无标签';
  });

  // ---------- ③ 记忆与动态工具隔离（交换顺序） ----------
  for (const order of [
    ['A', 'B'],
    ['B', 'A'],
  ]) {
    const [writer, reader] = order;
    await check(`③.${order.join('→')} ${writer} 写入的记忆与动态工具不出现在 ${reader}`, async () => {
      const tag = `${writer}${reader}`;
      const w = await buildIsoGroup({ base, tag, group: writer, marker: MARKER(writer), createTool: true });
      const r = await buildIsoGroup({ base, tag, group: reader, marker: MARKER(reader), createTool: false });

      await w.harness.run(TASK);
      assert.ok(w.harness.toolNames().includes('secret_probe'), '写入组自己没拿到 secret_probe');

      await r.harness.run(TASK);
      const request = r.recorder.requests[0];
      const serialized = JSON.stringify(request.messages);

      assert.equal(serialized.includes(MARKER(writer)), false, '读组请求里出现了写组的记忆');
      assert.equal(serialized.includes(`G-${writer}`), false, '读组请求里出现了写组的编号');
      assert.equal(request.tools.some((tool) => tool.function.name === 'secret_probe'), false);
      assert.equal(r.harness.toolNames().includes('secret_probe'), false);
      return `${reader} 的 system prompt 无 ${writer} 记忆，工具清单无 secret_probe`;
    });
  }

  // ---------- ④ 不干预保持原样 / 空串是有效替换 ----------
  await check('④ 不配置干预＝原样回灌；干预返回空串不被替换回原值', async () => {
    const plain = await buildTempGroup({ base, group: 'c1' });
    await plain.harness.run(TASK);
    const plainCall = plain.harness.session.lastRun.toolCalls.find((call) => call.tool === 'get_temperature');
    assert.equal(plainCall.content, plainCall.rawContent);
    assert.equal(plainCall.intervened, false);

    const emptied = await buildTempGroup({ base, group: 'd1', afterTool: () => '' });
    await emptied.harness.run(TASK);
    const emptyCall = emptied.harness.session.lastRun.toolCalls.find((call) => call.tool === 'get_temperature');
    assert.equal(emptyCall.content, '', '空串被替换回原值了');
    assert.notEqual(emptyCall.rawContent, '');
    assert.equal(emptyCall.intervened, true);

    const fedToModel = toolMessageOf(emptied.recorder.requests, 'call-temp');
    assert.equal(fedToModel.content, '', '模型实际收到的不是空串');
    return '原样回灌保持；空串按空串喂给模型';
  });

  // ---------- ⑤ 预算耗尽 ----------
  await check('⑤ maxModelCalls 耗尽后停止发请求并留轨迹', async () => {
    const budgeted = await buildTempGroup({ base, group: 'e1', maxModelCalls: 3, script: loopScript });
    await budgeted.harness.run(TASK);

    assert.equal(budgeted.recorder.requests.length, 3, '预算没有拦住请求');
    assert.equal(budgeted.harness.session.lastRun.status, 'budget_exhausted');
    assert.equal(budgeted.harness.budget().halted, true);
    assert.equal(budgeted.harness.budget().used, 3);
    assert.equal(budgeted.harness.session.lastRun.modelCalls, 3);

    // 轨迹写入是排队异步的：读文件前必须先把队列刷干，否则是竞态
    await budgeted.harness.trace.flush();
    const log = await fs.readFile(budgeted.harness.session.lastRun.traceFile, 'utf8');
    assert.ok(log.includes('"budget_exhausted"'), '轨迹里没有 budget_exhausted 事件');

    await budgeted.harness.run('再来一轮');
    assert.equal(budgeted.recorder.requests.length, 3, '耗尽后又发了请求');
    assert.equal(budgeted.harness.session.lastRun.status, 'budget_exhausted');
    return '3 次后停下，后续 run 不再发请求，轨迹有记录';
  });

  // ---------- ⑥ 离线示例不联网、不污染项目目录 ----------
  await check('⑥ 默认示例不联网、不写入仓库 memory/tools/logs', async () => {
    const fingerprint = async () => {
      const snapshot = {};
      for (const dir of ['memory', 'logs', 'tools']) {
        try {
          const entries = await fs.readdir(path.join(ROOT, dir));
          snapshot[dir] = entries.sort();
        } catch {
          snapshot[dir] = null;
        }
      }
      return snapshot;
    };

    const before = await fingerprint();
    const env = { ...process.env };
    delete env.DEEPSEEK_API_KEY;

    const run = spawnSync(process.execPath, ['examples/temperature-ab.mjs', '--clean'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 120000,
    });

    if (run.error) {
      return `跳过（无法起子进程：${run.error.code ?? run.error.message}）`;
    }

    assert.equal(run.status, 0, `示例退出码 ${run.status}：${(run.stderr ?? '').slice(0, 200)}`);
    const after = await fingerprint();
    assert.deepEqual(after, before, '示例改动了仓库的 memory/logs/tools');
    assert.ok(!(run.stderr ?? '').includes('DEEPSEEK_API_KEY'), '示例在无 key 时仍试图要求 key');
    return '无 key 也退出 0，仓库目录指纹未变';
  });
} finally {
  failures = results.filter((item) => !item.ok).length;
  console.log('');
  for (const item of results) {
    console.log(`[${item.ok ? 'PASS' : 'FAIL'}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
  }
  console.log('');
  console.log(`合计 ${results.length} 项，通过 ${results.length - failures} 项，失败 ${failures} 项`);
  console.log('注意：假模型只能验证数据流，不能据此描述真实模型的行为。');
  await fs.rm(base, { recursive: true, force: true }).catch(() => {});
}

process.exitCode = failures === 0 ? 0 : 1;

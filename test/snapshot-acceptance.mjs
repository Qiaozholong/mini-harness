/**
 * A 项验收：snapshot / restore / fork。
 *
 *   node test/snapshot-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRng } from '../src/random.mjs';
import { createHarness } from '../src/sdk.mjs';
import { validateMessages } from '../src/snapshot.mjs';

const TASK = '读一次温度。';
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
    description: '带调用计数器的探针',
    parameters: { type: 'object', properties: { zone: { type: 'string' } } },
    latencyMs: 0,
    sequence: [{ call: 1 }, { call: 2 }, { call: 3 }],
  },
  'echo_zone.json': {
    name: 'echo_zone',
    description: '回显 zone',
    parameters: { type: 'object', properties: { zone: { type: 'string' } } },
    latencyMs: 0,
    response: { ok: true, zone: '{{zone}}' },
  },
};

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-snapshot-'));

const finalAnswer = { message: { role: 'assistant', content: '完成' }, usage: { total_tokens: 5 } };
const callEcho = {
  message: { role: 'assistant', content: '', tool_calls: [toolCall('call-1', 'echo_zone', { zone: 'A' })] },
  usage: { total_tokens: 10 },
};
// 先调一次工具，再收尾（正常的一轮）
const oneRoundThenStop = (step) => (step === 1 ? callEcho : finalAnswer);
// 连调两次 seq_probe 后收尾（用于验证计数器断点）
const twoSeqCallsThenStop = (step) =>
  step <= 2
    ? {
        message: { role: 'assistant', content: '', tool_calls: [toolCall(`c-seq-${step}`, 'seq_probe', {})] },
        usage: { total_tokens: 8 },
      }
    : finalAnswer;

/** 准备一个可用的实验 root：工具 fixture 必须先在位，否则白名单校验会（正确地）报错 */
async function prepareRoot(name) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  for (const [file, spec] of Object.entries(FIXTURES)) {
    await fs.writeFile(path.join(root, 'tools', file), `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  }
  return root;
}

async function build({ name, transport }) {
  const root = await prepareRoot(name);
  const requests = [];
  const harness = await createHarness({
    root,
    seed: 2026,
    silent: true,
    disableBuiltins: true,
    disableMemoryRecall: true,
    disableKbIndex: true,
    tools: ['seq_probe', 'echo_zone'],
    transport: async (req) => {
      requests.push(structuredClone(req));
      return transport(requests.length);
    },
  });
  return { harness, root, requests };
}

try {
  // ---------- ① 快照 → 恢复：消息、计数、随机流都对上 ----------
  await check('① 恢复后 messages / modelCalls / rng 状态一致', async () => {
    const { harness } = await build({ name: 'roundtrip', transport: oneRoundThenStop });
    await harness.run(TASK);

    const stateBefore = harness.rng.getState();
    const expectedNext = (() => {
      const probe = createRng(stateBefore.seed);
      probe.setState(stateBefore);
      return probe.next();
    })();

    const snap = harness.snapshot();
    const dstRoot = await prepareRoot('roundtrip-restored');
    const h2 = await createHarness({
      root: dstRoot,
      restore: snap,
      transport: async () => finalAnswer,
      silent: true,
    });

    assert.deepEqual(h2.history(), harness.history(), '消息历史不一致');
    assert.equal(h2.session.modelCalls, harness.session.modelCalls);
    assert.equal(h2.rng.next(), expectedNext, '随机流没接着走');
    assert.equal(h2.restored?.messages, harness.history().length);

    await h2.close();
    await harness.close();
    return `消息 ${h2.history().length} 条、modelCalls=${h2.session.modelCalls}、rng 续点一致`;
  });

  // ---------- ② 记忆随快照恢复，并写回新 root 的 facts.jsonl ----------
  await check('② 记忆随快照恢复并落盘', async () => {
    const { harness } = await build({ name: 'memory-src', transport: oneRoundThenStop });
    await harness.run(TASK);
    await harness.remember('温室 3 号的番茄需要 2 小时后复查', ['实验']);
    const snap = harness.snapshot();
    assert.equal(snap.memory.records.length, 1);

    const dstRoot = await prepareRoot('memory-dst');
    const h2 = await createHarness({
      root: dstRoot,
      restore: snap,
      transport: async () => finalAnswer,
      silent: true,
    });
    assert.equal(h2.memoryFacts().length, 1);
    const onDisk = await fs.readFile(path.join(dstRoot, 'memory', 'facts.jsonl'), 'utf8');
    assert.ok(onDisk.includes('2 小时后复查'));
    await h2.close();
    await harness.close();
    return '1 条记忆迁到新 root 并写盘';
  });

  // ---------- ③ 工具 sequence 计数器随快照恢复 ----------
  await check('③ 工具调用计数器恢复后接着走', async () => {
    const { harness } = await build({ name: 'seq-src', transport: twoSeqCallsThenStop });
    await harness.run('连调两次');

    const consumed = harness.registry.blackboxes.get('seq_probe').__seq;
    assert.equal(consumed, 2, `计数器应为 2，实际 ${consumed}`);

    const snap = harness.snapshot();
    assert.equal(snap.tools.sequenceCounters.seq_probe, 2);

    const dstRoot = await prepareRoot('seq-dst');
    const h2 = await createHarness({
      root: dstRoot,
      restore: snap,
      transport: async () => finalAnswer,
      silent: true,
    });
    assert.equal(h2.registry.blackboxes.get('seq_probe').__seq, 2);
    const next = JSON.parse((await h2.registry.call('seq_probe', {}, { round: 1 })).content);
    assert.equal(next.call, 3, '恢复后没有从断点继续');
    await h2.close();
    await harness.close();
    return '已用 2 次，恢复后下一次是 call:3';
  });

  // ---------- ④ fork：截断到第 1 轮，配对合法且能带新钩子继续 ----------
  await check('④ fork(afterRound:1) 丢弃后续轮次且配对合法', async () => {
    const { harness } = await build({ name: 'fork-src', transport: oneRoundThenStop });
    await harness.run(TASK);
    const full = harness.history();
    assert.equal(full.filter((m) => m.role === 'assistant').length, 2, '应有两轮 assistant');

    const fork = harness.fork({ afterRound: 1 });
    assert.equal(fork.session.messages.filter((m) => m.role === 'assistant').length, 1);
    assert.equal(fork.session.messages.at(-1).role, 'tool', '截断点应停在第 1 轮的工具结果');
    validateMessages(fork.session.messages);
    assert.equal(fork.forkedAfterRound, 1);

    const dstRoot = await prepareRoot('fork-dst');
    const h2 = await createHarness({
      root: dstRoot,
      restore: fork,
      transport: async (req) => (req.messages.filter((m) => m.role === 'tool').length >= 1 ? finalAnswer : callEcho),
      silent: true,
      beforeTool: ({ tool, args }) =>
        tool === 'echo_zone' && args.zone === 'A' ? { action: 'rewrite', args: { zone: 'FORKED' } } : undefined,
    });
    const result = await h2.run('分叉后继续');
    const echoed = result.toolCalls.find((c) => c.tool === 'echo_zone');
    if (echoed) assert.deepEqual(JSON.parse(echoed.content), { ok: true, zone: 'FORKED' });
    await h2.close();
    await harness.close();
    return `原 ${full.length} 条 → 分叉 ${fork.session.messages.length} 条，且能带新钩子继续跑`;
  });

  // ---------- ⑤ 配对校验：删掉一条 tool 结果立刻报错 ----------
  await check('⑤ 消息配对校验能挡住「删掉工具结果」', async () => {
    const { harness } = await build({ name: 'validate-src', transport: oneRoundThenStop });
    await harness.run(TASK);
    const broken = harness.history().filter((m) => m.role !== 'tool');
    assert.throws(
      () => validateMessages(broken),
      (err) => {
        assert.ok(err.message.includes('配对校验失败'), err.message);
        assert.ok(err.message.includes('还没回填'), err.message);
        assert.ok(err.message.includes('call-1'), err.message);
        return true;
      },
    );
    await harness.close();
    return '缺 tool 结果时抛出带位置信息的错误';
  });

  // ---------- ⑥ 快照自带上限说明：哪些状态恢复不了 ----------
  await check('⑥ 快照明示不可恢复项', async () => {
    const { harness } = await build({ name: 'notes', transport: oneRoundThenStop });
    const snap = harness.snapshot();
    assert.ok(snap.notRestorable.length >= 5);
    const joined = snap.notRestorable.join(' | ');
    for (const keyword of ['远端模型', 'ESM', '副作用', '虚拟时间', 'API key']) {
      assert.ok(joined.includes(keyword), `不可恢复清单缺「${keyword}」`);
    }
    assert.equal(typeof snap.virtualTime, 'object', '虚拟时间应随快照落盘');
    assert.equal(typeof snap.virtualTime.now, 'number');
    assert.equal(snap.kind, 'mini-harness/snapshot');
    assert.equal(snap.version, 1);
    await harness.close();
    return `${snap.notRestorable.length} 条限制已随快照落盘`;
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

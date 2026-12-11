/**
 * Perennial 联调四项缺口的验收：
 *   ① h.compact()  原地替换历史（同一轨迹/指标/预算）
 *   ② h.audit()    只归档、不给模型看的通道
 *   ③ 共享预算     { used, limit } 多实例共用
 *   ④ world.at / every  虚拟时钟上的定时任务
 *
 *   node test/integration-gaps-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from '../src/sdk.mjs';
import { createWorld, parseDuration } from '../src/world.mjs';

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-gaps-'));
const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args ?? {}) } });

async function build({ name, script, ...options }) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  let step = 0;
  const harness = await createHarness({
    root,
    silent: true,
    disableBuiltins: true,
    tools: [],
    transport: async (request) => {
      step += 1;
      const next = script(step, request);
      return { message: next, usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_cache_hit_tokens: 40 } };
    },
    ...options,
  });
  return harness;
}

const answer = (text) => ({ role: 'assistant', content: text });
const callTool = (id, name, args) => ({ role: 'assistant', content: '', tool_calls: [toolCall(id, name, args)] });

try {
  // ---------- ① compact 替换历史，同一实例继续跑 ----------
  await check('① compact 原地替换历史，轨迹与指标不中断', async () => {
    const harness = await build({
      name: 'compact',
      script: (step) => (step === 1 ? answer('第一期结束') : answer('第二期结束')),
    });
    await harness.run('第一期开始');
    const before = harness.history().length;

    const compacted = harness.compact({ messages: [{ role: 'user', content: '交接：种子已发芽，基质 54%。' }], note: '跨期压缩' });
    assert.equal(compacted.before, before);
    assert.equal(compacted.after, 2, '应补回 system + 一条交接消息');
    assert.equal(harness.history()[0].role, 'system');
    assert.equal(harness.history()[1].content, '交接：种子已发芽，基质 54%。');

    await harness.run('第二期开始');
    assert.equal(harness.stats().llmCalls, 2, '同一个 harness 应累计到 2 次模型调用');

    await harness.trace.flush();
    const log = await fs.readFile(harness.trace.file, 'utf8');
    assert.ok(log.includes('"compacted"'), '轨迹里应有 compacted 事件');
    assert.ok(log.includes('跨期压缩'), 'note 应落进轨迹');
    await harness.close();
    return `${before} 条 → 2 条，同轨迹继续`;
  });

  // ---------- ② compact 拒绝破坏配对的 messages ----------
  await check('② compact 拒绝破坏 tool_call 配对的历史', async () => {
    const harness = await build({ name: 'compact-invalid', script: () => answer('ok') });
    await harness.run('随便说一句');
    let message = '';
    try {
      harness.compact({ messages: [{ role: 'tool', tool_call_id: 'ghost', content: '孤儿结果' }] });
    } catch (err) {
      message = String(err.message);
    }
    assert.ok(message.includes('tool_call_id'), `应报配对错误，实际：${message}`);
    await harness.close();
    return message.slice(0, 80);
  });

  // ---------- ③ audit 写独立文件，且不进 messages ----------
  await check('③ audit 落 audit/<runId>.jsonl，且不污染对话', async () => {
    const harness = await build({ name: 'audit', script: () => answer('收到') });
    await harness.run('开始');
    const beforeMessages = JSON.stringify(harness.history());

    const written = await harness.audit('device_log', { tempC: 19.5, soil: 54 });
    const text = await fs.readFile(written.file, 'utf8');
    assert.ok(written.file.includes(`${path.sep}audit${path.sep}`), `文件应在 audit/ 下：${written.file}`);
    assert.ok(text.includes('device_log') && text.includes('19.5'));
    assert.equal(JSON.stringify(harness.history()), beforeMessages, 'audit 不能改动对话历史');

    await harness.trace.flush();
    const log = await fs.readFile(harness.trace.file, 'utf8');
    assert.ok(log.includes('audit_written'), '轨迹应记录 audit_written（只记元信息）');
    await harness.close();
    return `写入 ${written.bytes} 字节，messages 未变`;
  });

  // ---------- ④ 共享预算：两个 harness 共用一个计数器 ----------
  await check('④ 共享 budget：两个实例合计到上限后都停止发请求', async () => {
    const budget = { used: 0, limit: 3 };
    const script = (step) => (step === 1 ? callTool('c1', 'noop', {}) : answer('done'));
    const first = await build({ name: 'budget-a', script, budget });
    const second = await build({ name: 'budget-b', script, budget });

    // 每个 harness 一次 run 会消耗 2 次调用（工具轮 + 收尾轮），但共享上限只有 3
    await first.run('第一次');
    assert.equal(budget.used, 2);
    const secondResult = await second.run('第二次');
    assert.equal(budget.used, 3, '合计不能超过上限');
    assert.ok(['budget_exhausted', 'done'].includes(secondResult.status), secondResult.status);
    if (secondResult.status === 'budget_exhausted') {
      assert.equal(secondResult.budget.shared, true);
    }

    const third = await second.run('第三次');
    assert.equal(third.status, 'budget_exhausted', '预算耗尽后不能再发请求');
    await first.close();
    await second.close();
    return `used=${budget.used}/${budget.limit}，耗尽后第三次直接 budget_exhausted`;
  });

  // ---------- ⑤ world.every 按间隔触发 ----------
  await check('⑤ world.every 在 advance 时按顺序触发', async () => {
    const world = createWorld({ label: 'timer-test' });
    const fired = [];
    world.every('30m', ({ now }) => fired.push(now), { label: 'half-hour' });
    world.advance(90 * 60 * 1000);
    assert.equal(fired.length, 3, `应触发 3 次，实际 ${fired.length}`);
    assert.deepEqual(fired, [30 * 60_000, 60 * 60_000, 90 * 60_000]);
    assert.equal(world.timerRuns.length, 3);
    assert.ok(world.actions.every((action) => action.kind === 'timer'));
    return `3 次（30/60/90 分钟），记录进 timerRuns 与 actions`;
  });

  // ---------- ⑥ world.at 一次性触发 ----------
  await check('⑥ world.at 只触发一次，之后不再执行', async () => {
    const world = createWorld();
    let fired = 0;
    world.at('1h', () => {
      fired += 1;
    });
    world.advance(3 * 3600_000);
    assert.equal(fired, 1, '一次性任务不该重复触发');
    assert.equal(world.timers().length, 0, '触发后应从注册表移除');
    return '触发 1 次后自动注销';
  });

  // ---------- ⑦ cancel 与时长解析 ----------
  await check('⑦ every 可 cancel；时长解析支持 s/m/h/d', () => {
    const world = createWorld();
    let fired = 0;
    const handle = world.every('10m', () => {
      fired += 1;
    });
    world.advance(10 * 60_000);
    assert.equal(handle.cancel(), true);
    world.advance(60 * 60_000);
    assert.equal(fired, 1, '取消后不该再触发');

    assert.equal(parseDuration('90s'), 90_000);
    assert.equal(parseDuration('2h'), 7_200_000);
    assert.equal(parseDuration('1d'), 86_400_000);
    assert.equal(parseDuration(1500), 1500);
    assert.throws(() => parseDuration('半小时'), /看不懂的时长/);
    assert.throws(() => world.every('0m', () => {}), /间隔必须大于 0/);
    return '取消生效，时长解析与非法输入都符合预期';
  });

  // ---------- ⑧ 定时任务抛错不会中断别的任务 ----------
  await check('⑧ 定时回调抛错被记下，不中断推进', async () => {
    const world = createWorld();
    let after = 0;
    world.every('10m', () => {
      throw new Error('传感器离线');
    }, { label: 'broken' });
    world.every('10m', () => {
      after += 1;
    }, { label: 'healthy' });
    world.advance(20 * 60_000);
    assert.equal(after, 2, '另一个任务应照常执行 2 次');
    const broken = world.timerRuns.filter((run) => run.label === 'broken');
    assert.equal(broken.length, 2);
    assert.ok(broken[0].error.includes('传感器离线'), '错误应记录在 timerRuns 上');
    return '坏任务记 error，好任务照跑';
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

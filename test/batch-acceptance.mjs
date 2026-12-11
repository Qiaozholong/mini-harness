/**
 * C 项（批量对比）验收：可复现性、种子生效、汇总口径。
 *
 *   node test/batch-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRng } from '../src/random.mjs';
import { pickLatency } from '../src/tools/blackbox.mjs';
import { createHarness } from '../src/sdk.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

function runBatch(args) {
  const env = { ...process.env };
  delete env.DEEPSEEK_API_KEY;
  const run = spawnSync(process.execPath, ['examples/batch-ab.mjs', ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 180000,
  });
  if (run.error) throw new Error(`无法起子进程：${run.error.code ?? run.error.message}`);
  assert.equal(run.status, 0, `批量脚本退出码 ${run.status}：${(run.stderr ?? '').slice(0, 300)}`);
  return JSON.parse(run.stdout);
}

const stripTiming = (record) => ({
  // 汇总里的耗时均值、明细里的耗时与轨迹路径都随墙钟/临时目录变化，比较时剔除
  summary: Object.fromEntries(
    Object.entries(record.summary).map(([group, summary]) => {
      const { durationMs, ...rest } = summary;
      return [group, rest];
    }),
  ),
  trials: Object.fromEntries(
    Object.entries(record.trials).map(([group, trials]) => [
      group,
      trials.map(({ durationMs, traceFile, ...rest }) => rest),
    ]),
  ),
});

try {
  // ---------- ① 随机源本身可复现 ----------
  await check('① createRng 同种子同序列、不同种子不同序列', () => {
    const a = Array.from({ length: 5 }, () => createRng(1234).next());
    assert.equal(new Set(a).size, 1, '同种子应产生同一个首值');
    const seqA = [];
    const seqB = [];
    const rngA = createRng(7);
    const rngB = createRng(7);
    for (let i = 0; i < 8; i += 1) {
      seqA.push(rngA.next());
      seqB.push(rngB.next());
    }
    assert.deepEqual(seqA, seqB);
    const different = createRng(8);
    assert.notEqual(different.next(), seqA[0]);
    return `8 个抽样一致，换种子即不同（首值 ${seqA[0].toFixed(6)}）`;
  });

  // ---------- ② 延迟抽样走注入的 rng ----------
  await check('② 黑盒延迟抽样受种子控制', () => {
    const one = pickLatency([10, 999], createRng(42));
    const two = pickLatency([10, 999], createRng(42));
    assert.equal(one, two);
    const other = pickLatency([10, 999], createRng(43));
    assert.ok(one >= 10 && one <= 999);
    assert.notEqual(one, other);
    return `seed42 → ${one}ms（重复一致），seed43 → ${other}ms`;
  });

  // ---------- ③ 同一 seed 跑两遍，观测字段完全一致 ----------
  await check('③ 同 seed 两批结果一致（忽略耗时与轨迹路径）', () => {
    const first = runBatch(['--runs', '3', '--seed', '5', '--json']);
    const second = runBatch(['--runs', '3', '--seed', '5', '--json']);
    assert.deepEqual(stripTiming(second), stripTiming(first));
    assert.equal(first.meta.baseSeed, 5);
    assert.equal(first.trials.A.length, 3);
    assert.equal(first.trials.B.length, 3);
    return `3 次 × 2 组，两批 JSON 逐字段一致`;
  });

  // ---------- ④ 换 seed 结果应发生变化 ----------
  await check('④ 换 seed 后抽样结果不同', () => {
    const a = runBatch(['--runs', '3', '--seed', '5', '--json']);
    const b = runBatch(['--runs', '3', '--seed', '6', '--json']);
    const planOf = (record) => record.trials.A.map((trial) => JSON.stringify(trial.plan)).join('|');
    assert.notEqual(planOf(a), planOf(b), '换种子后假模型抽样没变，说明种子没生效');
    return 'trial plan 已随种子变化';
  });

  // ---------- ⑤ 汇总口径：未触发干预的样本被单列 ----------
  await check('⑤ 未调用温度工具的样本单列，且不计入干预', () => {
    const record = runBatch(['--runs', '6', '--seed', '42', '--json']);
    const { A, B } = record.summary;
    assert.equal(A.noTempCall, B.noTempCall, '两组配对样本的未调用数应一致');
    assert.ok(B.noTempCall >= 0);

    const skipped = record.trials.B.filter((trial) => trial.tempCalls === 0);
    for (const trial of skipped) {
      assert.equal(trial.intervenedCount, 0, '没调温度却记了干预');
      assert.equal(trial.mentionsFedValue, false);
    }

    const touched = record.trials.B.filter((trial) => trial.tempCalls > 0);
    for (const trial of touched) {
      assert.ok(trial.intervenedCount >= 1, '调了温度却没记录干预');
      const last = trial.interventions[trial.interventions.length - 1];
      assert.ok(last.fed.includes('"temperature":78'), `回灌值不是 78：${last.fed}`);
      assert.ok(last.raw.includes('"temperature":24'), `原始值不是 24：${last.raw}`);
    }
    assert.equal(A.interventions, 0, 'A 组不该有干预');
    return `未调用 ${B.noTempCall} 例已排除，${touched.length} 例真实触到干预`;
  });

  // ---------- ⑥ 不指定 seed 时也有可追溯的 seed ----------
  await check('⑥ 不指定 seed 时仍记录实际种子', async () => {
    const harness = await createHarness({
      root: path.join(ROOT, '.tmp-seed-check'),
      silent: true,
      disableBuiltins: true,
      tools: [],
      transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 3 } }),
    });
    assert.equal(typeof harness.seed, 'number');
    await harness.run('x');
    // 轨迹写入是排队异步的：读文件前先刷队列，否则是竞态
    await harness.trace.flush();
    const log = await (await import('node:fs/promises')).readFile(harness.session.lastRun.traceFile, 'utf8');
    assert.ok(log.includes(`"seed":${harness.seed}`), '轨迹里没有记录 seed');
    await harness.close();
    await (await import('node:fs/promises')).rm(path.join(ROOT, '.tmp-seed-check'), { recursive: true, force: true });
    return `seed=${harness.seed} 已写入 run_start`;
  });
} finally {
  const failures = results.filter((item) => !item.ok).length;
  console.log('');
  for (const item of results) {
    console.log(`[${item.ok ? 'PASS' : 'FAIL'}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
  }
  console.log('');
  console.log(`合计 ${results.length} 项，通过 ${results.length - failures} 项，失败 ${failures} 项`);
  process.exitCode = failures === 0 ? 0 : 1;
}

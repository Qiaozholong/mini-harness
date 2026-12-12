/**
 * CLI / SDK 装配一致性验收（issue #25）。
 *
 *   node test/cli-assembly-acceptance.mjs
 *
 * 离线，不需要 API Key（子进程用临时 root，且不发起网络请求）。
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
const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-cli-'));

/** 给子进程用的干净环境：显式去掉 key，避免误连真实接口 */
const cleanEnv = () => {
  const env = { ...process.env };
  delete env.DEEPSEEK_API_KEY;
  return env;
};

const runCli = (args, cwd = ROOT) =>
  spawnSync(process.execPath, ['src/index.mjs', ...args], { cwd, encoding: 'utf8', env: cleanEnv(), timeout: 60000 });

try {
  // ① CLI 不再自己装配组件
  await check('① src/index.mjs 不再自建 Trace / Registry / Memory / Session', async () => {
    const source = await fs.readFile(path.join(ROOT, 'src', 'index.mjs'), 'utf8');
    const forbidden = [
      'new AgentSession',
      'new ToolRegistry',
      'new MemoryStore',
      'new KnowledgeBase',
      'new Metrics',
      'new Trace',
      'createLlm',
      'loadConfig',
    ];
    const hits = forbidden.filter((token) => source.includes(token));
    assert.deepEqual(hits, [], `CLI 里仍有第二套装配：${hits.join(', ')}`);
    assert.ok(source.includes("from './sdk.mjs'"), 'CLI 应从 sdk 引入');
    return '只剩 createHarness 一条装配路径';
  });

  // ② SDK 暴露 CLI 需要的访问器
  await check('② SDK 暴露 config / registry / memory / kb / metrics / trace / session', async () => {
    const root = path.join(base, 'accessors');
    await fs.mkdir(path.join(root, 'tools'), { recursive: true });
    await fs.mkdir(path.join(root, 'kb'), { recursive: true });
    const harness = await createHarness({
      root,
      silent: true,
      transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
    });

    const cfg = harness.config();
    assert.equal(typeof cfg.model, 'string');
    assert.equal(typeof cfg.maxRounds, 'number');
    assert.ok(cfg.paths && typeof cfg.paths.logs === 'string');
    assert.ok(harness.registry && typeof harness.registry.names === 'function');
    assert.equal(typeof harness.memory.size, 'number');
    assert.equal(typeof harness.kb.size, 'number');
    assert.equal(typeof harness.metrics.snapshot, 'function');
    assert.equal(typeof harness.trace.file, 'string');
    assert.ok(harness.session, '缺 session');
    await harness.close();
    return '七个访问器齐全';
  });

  // ③ SDK 装配注入 world（CLI 因此也具备，不再与 SDK 分化）
  await check('③ SDK 装配自带 world；工具通过 ctx.world 拿到同一实例', async () => {
    const root = path.join(base, 'world');
    await fs.mkdir(path.join(root, 'tools'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'tools', 'world_probe.mjs'),
      [
        'export const meta = { name: "world_probe", description: "读虚拟时间", parameters: { type: "object", properties: {} }, latencyMs: 0 };',
        'export default async (args, ctx) => ({ virtualNow: ctx.world ? ctx.world.now : null, hasWorld: Boolean(ctx.world) });',
      ].join('\n'),
      'utf8',
    );

    const harness = await createHarness({
      root,
      silent: true,
      tools: ['world_probe'],
      transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
    });
    const called = await harness.registry.call('world_probe', {}, { round: 1 });
    const payload = JSON.parse(called.content);
    assert.equal(payload.hasWorld, true, '工具没拿到 world');
    assert.equal(typeof payload.virtualNow, 'number');
    await harness.close();
    return `ctx.world 可用，virtualNow=${payload.virtualNow}`;
  });

  // ④ --help 可跑且不落轨迹
  await check('④ --help 正常退出，不产生轨迹文件', async () => {
    const root = path.join(base, 'help');
    await fs.mkdir(root, { recursive: true });
    const run = runCli(['--root', root, '--help']);
    assert.equal(run.status, 0, `退出码 ${run.status}：${run.stderr?.slice(0, 200)}`);
    assert.ok(run.stdout.includes('mini-harness'), '没有输出帮助');
    const exists = await fs.pathExists?.(path.join(root, 'logs'));
    const logs = await fs.readdir(path.join(root, 'logs')).catch(() => []);
    assert.deepEqual(logs, [], `不该产生轨迹：${exists} ${logs.join(',')}`);
    return '退出码 0，logs/ 为空';
  });

  // ⑤ 缺 key：退出码 1，且不留空轨迹
  await check('⑤ 缺 key 时退出码 1，不留下空轨迹文件', async () => {
    const root = path.join(base, 'nokey');
    await fs.mkdir(root, { recursive: true });
    const run = runCli(['--root', root, '--task', 'hello']);
    assert.equal(run.status, 1, `退出码应为 1，实际 ${run.status}`);
    assert.ok(
      `${run.stdout}${run.stderr}`.includes('DEEPSEEK_API_KEY'),
      `报错信息应指明缺少 key：${run.stdout}${run.stderr}`,
    );
    const logs = await fs.readdir(path.join(root, 'logs')).catch(() => []);
    assert.deepEqual(logs, [], `不该产生轨迹文件：${logs.join(',')}`);
    return '退出码 1，logs/ 未创建';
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

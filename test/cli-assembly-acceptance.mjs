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
import { fileURLToPath, pathToFileURL } from 'node:url';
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

const preloadPath = path.join(base, 'fake-fetch-preload.mjs');
await fs.writeFile(
  preloadPath,
  [
    'globalThis.fetch = async () =>',
    '  new Response(',
    '    JSON.stringify({',
    '      choices: [{ message: { role: "assistant", content: "CLI_OK" }, finish_reason: "stop" }],',
    '      usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },',
    '    }),',
    '    { status: 200, headers: { "content-type": "application/json" } },',
    '  );',
  ].join('\n'),
  'utf8',
);

const runCliOffline = (args, { input } = {}) =>
  spawnSync(process.execPath, ['--import', pathToFileURL(preloadPath).href, 'src/index.mjs', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input,
    env: { ...cleanEnv(), DEEPSEEK_API_KEY: 'offline-test-key', DEEPSEEK_BASE_URL: 'http://offline.invalid' },
    timeout: 60000,
  });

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

  // ⑥ 离线假 fetch：普通 CLI 单次输出 run.answer，--json 返回结构化结果
  await check('⑥ 离线假 fetch：普通 CLI 单次输出 assistant> CLI_OK，--json 返回结构化结果', async () => {
    const rootNormal = path.join(base, 'cli-normal');
    await fs.mkdir(rootNormal, { recursive: true });
    const normal = runCliOffline(['--root', rootNormal, '--task', 'hello']);
    assert.equal(normal.status, 0, `普通 CLI 退出码 ${normal.status}：${normal.stderr}`);
    assert.ok(normal.stdout.includes('assistant> CLI_OK'), `普通输出未打印 answer：${normal.stdout}`);
    assert.equal(normal.stdout.includes('[object Object]'), false, `普通输出出现 [object Object]：${normal.stdout}`);
    assert.ok(normal.stdout.includes('[出口] status=done'), '普通输出缺少出口报告');

    const rootJson = path.join(base, 'cli-json');
    await fs.mkdir(rootJson, { recursive: true });
    const asJson = runCliOffline(['--root', rootJson, '--task', 'hello', '--json']);
    assert.equal(asJson.status, 0, `--json 退出码 ${asJson.status}：${asJson.stderr}`);
    const parsed = JSON.parse(asJson.stdout);
    assert.equal(parsed.status, 'done');
    assert.equal(parsed.answer, 'CLI_OK');
    return '普通输出=CLI_OK，--json.answer=CLI_OK';
  });

  // ⑦ 离线假 fetch：REPL 与 SDK run 契约保持不变
  await check('⑦ 离线假 fetch：REPL 输出正常且 SDK/session 契约不变', async () => {
    const rootRepl = path.join(base, 'cli-repl');
    await fs.mkdir(rootRepl, { recursive: true });
    const repl = runCliOffline(['--root', rootRepl, '--repl'], { input: 'hello\n/exit\n' });
    assert.equal(repl.status, 0, `REPL 退出码 ${repl.status}：${repl.stderr}`);
    assert.ok(repl.stdout.includes('assistant> CLI_OK'), `REPL 未打印 answer：${repl.stdout}`);
    assert.equal(repl.stdout.includes('[object Object]'), false, 'REPL 不应出现 [object Object]');

    const rootSdk = path.join(base, 'sdk-contract');
    await fs.mkdir(rootSdk, { recursive: true });
    const harness = await createHarness({
      root: rootSdk,
      silent: true,
      transport: async () => ({ message: { role: 'assistant', content: 'SDK_OK' }, usage: { total_tokens: 4 } }),
    });
    const sdkResult = await harness.run('hi');
    assert.equal(typeof sdkResult, 'object');
    assert.equal(sdkResult.answer, 'SDK_OK');
    const sessionAnswer = await harness.session.run('hi again');
    assert.equal(typeof sessionAnswer, 'string');
    assert.equal(sessionAnswer, 'SDK_OK');
    await harness.close();
    return 'REPL=CLI_OK，harness.run 返回对象，session.run 返回字符串';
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

/**
 * 「tool_create 产物重启后能否复加载」验收。
 *
 *   node test/tool-create-reload.mjs
 *
 * 离线，不需要 API Key。两段验证：
 *   1. 同一进程里新建 harness（新 registry，重新读盘）
 *   2. 起一个子进程（真·重启）再加载一次
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHarness } from '../src/sdk.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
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

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-reload-'));
const root = path.join(base, 'lab');

const CREATE_SPEC = {
  name: 'inventory_probe',
  description: '按仓库与 SKU 查询库存（运行期注册出来的工具）',
  parameters: {
    type: 'object',
    properties: { warehouse: { type: 'string' }, sku: { type: 'string' } },
    required: ['sku'],
  },
  latencyMs: [1, 3],
  response: { ok: true, warehouse: '{{warehouse}}', sku: '{{sku}}', onHand: 42 },
};

/** 剧本：先 tool_create 注册工具，再收尾 */
const script = (step) =>
  step === 1
    ? {
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [toolCall('c-create', 'tool_create', CREATE_SPEC)],
        },
        usage: { total_tokens: 20 },
      }
    : { message: { role: 'assistant', content: '工具已注册' }, usage: { total_tokens: 5 } };

try {
  // ---------- ① 运行期注册会落盘 ----------
  await check('① tool_create 把工具写成 tools/<name>.json', async () => {
    await fs.mkdir(path.join(root, 'tools'), { recursive: true });
    await fs.mkdir(path.join(root, 'kb'), { recursive: true });

    const harness = await createHarness({
      root,
      silent: true,
      transport: async (request) => script(1 + request.messages.filter((m) => m.role === 'tool').length),
    });
    const result = await harness.run('注册一个库存查询工具');
    assert.equal(result.status, 'done');

    const file = path.join(root, 'tools', 'inventory_probe.json');
    const raw = await fs.readFile(file, 'utf8');
    const spec = JSON.parse(raw);
    assert.equal(spec.name, 'inventory_probe');
    assert.equal(spec.description, CREATE_SPEC.description);
    assert.deepEqual(spec.parameters.required, ['sku']);
    assert.deepEqual(spec.response, CREATE_SPEC.response);
    await harness.close();
    return `已落盘 ${path.basename(file)}（${raw.length} 字节）`;
  });

  // ---------- ② 新 harness（新 registry）能重新加载 ----------
  await check('② 新建 harness 时从磁盘重新加载并可调用', async () => {
    const harness = await createHarness({
      root,
      silent: true,
      transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
    });
    assert.ok(harness.toolNames().includes('inventory_probe'), '工具清单里没有重新加载到');

    // 暴露给模型的声明仍只有 name/description/parameters（不外泄 latencyMs/response）
    const exposed = harness.tools().find((tool) => tool.name === 'inventory_probe');
    assert.ok(exposed, '没暴露给模型');
    assert.deepEqual(Object.keys(exposed).sort(), ['description', 'name', 'parameters']);

    const called = JSON.parse(
      (await harness.registry.call('inventory_probe', { warehouse: 'W7', sku: 'SKU-9' }, { round: 1 })).content,
    );
    assert.equal(called.sku, 'SKU-9');
    assert.equal(called.warehouse, 'W7');
    assert.equal(called.onHand, 42);
    await harness.close();
    return '加载成功、参数插值正常、声明不外泄实现';
  });

  // ---------- ③ 真·重启：子进程里再加载一次 ----------
  await check('③ 子进程（真重启）也能加载并调用', async () => {
    const probePath = path.join(base, 'probe.mjs');
    const indexUrl = new URL(`file://${path.join(REPO, 'index.mjs').replace(/\\/g, '/')}`).href;
    await fs.writeFile(
      probePath,
      `import { createHarness } from ${JSON.stringify(indexUrl)};
const h = await createHarness({
  root: ${JSON.stringify(root)},
  silent: true,
  transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
});
const call = await h.registry.call('inventory_probe', { warehouse: 'W9', sku: 'SKU-1' }, { round: 1 });
console.log(JSON.stringify({ tools: h.toolNames(), content: call.content }));
await h.close();
`,
      'utf8',
    );

    const run = spawnSync(process.execPath, [probePath], { cwd: REPO, encoding: 'utf8', timeout: 60000 });
    assert.equal(run.status, 0, `子进程失败：${(run.stderr ?? '').slice(0, 300)}`);
    const payload = JSON.parse(run.stdout.trim());
    assert.ok(payload.tools.includes('inventory_probe'), '子进程没加载到该工具');
    assert.equal(JSON.parse(payload.content).sku, 'SKU-1');
    return `子进程加载到 ${payload.tools.length} 个工具`;
  });

  // ---------- ④ 重复注册同名工具会被拒 ----------
  await check('④ 重启后重复注册同名工具返回 NAME_TAKEN', async () => {
    const harness = await createHarness({
      root,
      silent: true,
      transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
    });
    const again = JSON.parse(
      (await harness.registry.call('tool_create', { name: 'inventory_probe', description: '重复注册' }, { round: 1 }))
        .content,
    );
    assert.equal(again.ok, false);
    assert.equal(again.error, 'NAME_TAKEN');
    await harness.close();
    return 'NAME_TAKEN';
  });

  // ---------- ⑤ 白名单能精确引入重启后加载到的工具 ----------
  await check('⑤ 重启后可按白名单只放行该工具', async () => {
    const harness = await createHarness({
      root,
      silent: true,
      tools: ['inventory_probe'],
      transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
    });
    assert.deepEqual(harness.toolNames(), ['inventory_probe']);
    await harness.close();
    return '白名单精确生效';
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

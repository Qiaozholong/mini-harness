/**
 * issue #2 验收：`systemAppend` 只追加、不替换。
 *
 *   node test/system-append-acceptance.mjs
 *
 * 离线，不需要 API Key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHarness } from '../src/sdk.mjs';

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-append-'));

async function build({ name, ...options }) {
  const root = path.join(base, name);
  await fs.mkdir(path.join(root, 'tools'), { recursive: true });
  await fs.mkdir(path.join(root, 'kb'), { recursive: true });
  const requests = [];
  const harness = await createHarness({
    root,
    silent: true,
    logRequests: true,
    disableMemoryRecall: true,
    disableKbIndex: true,
    transport: async (request) => {
      requests.push(structuredClone(request));
      return { message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } };
    },
    ...options,
  });
  return { harness, requests };
}

const systemOf = (request) => request.messages.find((m) => m.role === 'system')?.content ?? '';

try {
  // ---------- ① 只给 append：默认提示仍在 ----------
  await check('① systemAppend 追加在默认提示之后，默认段落没丢', async () => {
    const { harness, requests } = await build({ name: 'append-only', systemAppend: '【实验约束】不要调用任何工具。' });
    await harness.run('随便问一句');
    const system = systemOf(requests[0]);

    assert.ok(system.includes('## 工具纪律'), '默认段落丢了');
    assert.ok(system.includes('【实验约束】'), '追加段没写进去');
    assert.ok(system.indexOf('## 工具纪律') < system.indexOf('【实验约束】'), '追加段位置不对');
    await harness.close();
    return `system 长度 ${system.length}，默认段 + 追加段都在`;
  });

  // ---------- ② 显式 system + append：两者拼接 ----------
  await check('② 显式 system 与 append 同时给，结果是拼接而不是覆盖', async () => {
    const { harness, requests } = await build({
      name: 'append-both',
      system: '你是温室巡检助手。',
      systemAppend: '【补充】只读工具，不要下结论。',
    });
    await harness.run('检查一下');
    const system = systemOf(requests[0]);

    assert.ok(system.startsWith('你是温室巡检助手。'), system);
    assert.ok(system.includes('【补充】只读工具'));
    assert.equal(system.includes('## 工具纪律'), false, '显式 system 时不该混入默认段落');
    await harness.close();
    return '显式 system + 追加段，未混入默认段落';
  });

  // ---------- ③ 不给 append 时行为不变 ----------
  await check('③ 不传 systemAppend 时与之前完全一致', async () => {
    const { harness, requests } = await build({ name: 'no-append' });
    await harness.run('随便问一句');
    const system = systemOf(requests[0]);
    assert.ok(system.includes('## 工具纪律'));
    assert.equal(system.includes('【'), false, '不该凭空出现追加段');
    await harness.close();
    return '默认提示原样';
  });

  // ---------- ④ 快照会带上 append 段 ----------
  await check('④ systemAppend 进快照并能恢复', async () => {
    const { harness } = await build({ name: 'append-snap', systemAppend: '【实验约束】保持简洁。' });
    await harness.run('随便问一句');
    const snap = harness.snapshot();
    assert.equal(snap.config.systemAppend, '【实验约束】保持简洁。');

    const dst = path.join(base, 'append-snap-dst');
    await fs.mkdir(path.join(dst, 'tools'), { recursive: true });
    const restored = await createHarness({
      root: dst,
      restore: snap,
      silent: true,
      transport: async () => ({ message: { role: 'assistant', content: 'ok' }, usage: { total_tokens: 2 } }),
    });
    assert.equal(restored.session.systemAppend, '【实验约束】保持简洁。');
    await restored.close();
    await harness.close();
    return '快照里带上了 append 段';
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

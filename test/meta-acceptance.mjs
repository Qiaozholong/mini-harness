/**
 * 元验收（issue #9）：机检「测试一律不调真实模型」+「文档套件表与实际文件一致」。
 *
 *   node test/meta-acceptance.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const testFiles = (await fs.readdir(HERE)).filter((file) => file.endsWith('.mjs')).sort();
const SELF = 'meta-acceptance.mjs';

async function readAll() {
  const map = new Map();
  for (const file of testFiles) map.set(file, await fs.readFile(path.join(HERE, file), 'utf8'));
  return map;
}

const contents = await readAll();

try {
  // ---------- ① 测试文件不得真的去调真实模型 ----------
  await check('① 没有任何测试走 --real 或指向真实端点', () => {
    // 判据是「真的用」，不是「出现过这个词」：注释里提到、delete env.X 做保险都不算
    const forbidden = [
      { token: '--real', why: '走真实模型参数' },
      { token: 'api.deepseek.com', why: '指向真实端点' },
    ];
    const offenders = [];
    for (const [file, text] of contents) {
      if (file === SELF) continue; // 本文件只是定义这些判据
      for (const { token, why } of forbidden) {
        if (text.includes(token)) offenders.push(`${file} 含 ${token}（${why}）`);
      }
    }
    assert.deepEqual(offenders, [], `测试里出现了真实模型调用：${offenders.join('；')}`);
    return `${testFiles.length - 1} 个测试（不含本文件）均未指向真实端点`;
  });

  // ---------- ② 凡是用 createHarness / createLlm 的测试，必须注入假 transport ----------
  await check('② 每个用 createHarness 或 createLlm 的测试都注入了假 transport', () => {
    const needsTransport = testFiles.filter(
      (file) => contents.get(file).includes('createHarness(') || contents.get(file).includes('createLlm('),
    );
    const missing = needsTransport.filter((file) => !contents.get(file).includes('transport'));
    assert.deepEqual(missing, [], `这些测试没有注入 transport：${missing.join(', ')}`);
    return `${needsTransport.length} 个测试都注入了假 transport`;
  });

  // ---------- ③ 文档套件表与实际测试文件一一对应 ----------
  await check('③ docs/ACCEPTANCE.md 的套件表与实际 test/ 文件一致', async () => {
    const doc = await fs.readFile(path.join(ROOT, 'docs', 'ACCEPTANCE.md'), 'utf8');
    const listed = [...doc.matchAll(/^\| `([a-z0-9-]+\.mjs)` \|/gm)].map((match) => match[1]).sort();
    assert.deepEqual(listed, testFiles, `文档登记 ${listed.length} 个，实际 ${testFiles.length} 个`);

    const stated = Number((doc.match(/合计 \*\*(\d+) 项\*\*/) ?? [])[1]);
    const counted = [...doc.matchAll(/^\| `[a-z0-9-]+\.mjs` \| (\d+) \|/gm)].reduce(
      (sum, match) => sum + Number(match[1]),
      0,
    );
    assert.equal(stated, counted, `合计写 ${stated}，表内逐项相加 ${counted}`);
    return `${listed.length} 套 / 合计 ${counted} 项，文档与文件一致`;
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

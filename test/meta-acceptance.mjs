/**
 * 元验收（issue #9）：机检「测试一律不调真实模型」+「文档套件表与实际文件一致」。
 *
 *   node test/meta-acceptance.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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

  // ---------- ④ 版本号三处一致（便宜、必须常驻） ----------
  await check('④ package.json / README 顶部 / CHANGELOG 末行的版本号一致', async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
    const changelog = await fs.readFile(path.join(ROOT, 'docs', 'CHANGELOG.md'), 'utf8');

    const readmeVersion = (readme.match(/版本 `(\d+\.\d+\.\d+)`/) ?? [])[1];
    const changelogVersions = [...changelog.matchAll(/^\| `(\d+\.\d+\.\d+)` \|/gm)].map((match) => match[1]);

    assert.equal(readmeVersion, pkg.version, `README 顶部写 ${readmeVersion}，package.json 是 ${pkg.version}`);
    assert.equal(
      changelogVersions.at(-1),
      pkg.version,
      `CHANGELOG 最后一个版本是 ${changelogVersions.at(-1)}，package.json 是 ${pkg.version}`,
    );
    return `${pkg.version}（三处一致）`;
  });

  // ---------- ⑤ README 的自测项数字与验收表一致（便宜、必须常驻） ----------
  await check('⑤ README 规模表与覆盖段的「N 项 / M 套」和验收表一致', async () => {
    const readme = await fs.readFile(path.join(ROOT, 'README.md'), 'utf8');
    const doc = await fs.readFile(path.join(ROOT, 'docs', 'ACCEPTANCE.md'), 'utf8');

    const scale = readme.match(/自测项 \| (\d+) 项（(\d+) 套）/);
    const section = readme.match(/(\d+) 套 \/ (\d+) 项，\*\*全部离线/);
    const total = Number((doc.match(/合计 \*\*(\d+) 项\*\*/) ?? [])[1]);
    const suites = [...doc.matchAll(/^\| `[a-z0-9-]+\.mjs` \|/gm)].length;

    assert.ok(scale, 'README 规模表里找不到「自测项」行');
    assert.ok(section, 'README 覆盖段里找不到「N 套 / M 项」');
    assert.equal(Number(scale[1]), total, `规模表写 ${scale[1]} 项，验收表是 ${total} 项`);
    assert.equal(Number(scale[2]), suites, `规模表写 ${scale[2]} 套，验收表是 ${suites} 套`);
    assert.equal(Number(section[1]), suites, `覆盖段写 ${section[1]} 套，验收表是 ${suites} 套`);
    assert.equal(Number(section[2]), total, `覆盖段写 ${section[2]} 项，验收表是 ${total} 项`);
    return `${total} 项 / ${suites} 套，README 四处数字一致`;
  });
  await check('⑥ 付费示例未显式授权时在装配前退出', () => {
    for (const file of ['library-usage.mjs', 'permission-lapse.mjs']) {
      const result = spawnSync(process.execPath, [path.join(ROOT, 'examples', file)], {
        env: { SystemRoot: process.env.SystemRoot ?? '' },
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.equal(result.status, 2, file);
      assert.match(result.stderr, /--real/, file);
    }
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

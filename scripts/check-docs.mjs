/**
 * 发版前的文档一致性全检（**不进 `npm test`**，因为要重跑全部套件数项数，约 2 分钟）。
 *
 *   npm run check:docs
 *
 * 分工：
 *   - `test/meta-acceptance.mjs`（在 npm test 里）：版本号三处一致、套件表与文件一致、README 数字一致
 *   - 本脚本（发版前手动）：额外核对规模数字、轨迹事件数量、目录树、示例索引、相对链接、
 *     「已知限制」里可机检的断言，并**真跑一遍**确认运行时项数等于文档声明
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve('.');
const read = (rel) => fs.readFile(path.join(ROOT, rel), 'utf8');
const exists = async (rel) => {
  try {
    await fs.access(path.join(ROOT, rel));
    return true;
  } catch {
    return false;
  }
};

const rows = [];
const add = (name, ok, detail) => rows.push({ name, ok, detail });

const pkg = JSON.parse(await read('package.json'));
const readme = await read('README.md');
const acceptance = await read('docs/ACCEPTANCE.md');
const roadmap = await read('docs/ROADMAP.md');

// 1) 版本与 tag
const tag = spawnSync('git', ['describe', '--tags', '--abbrev=0'], { encoding: 'utf8' }).stdout.trim();
add('最新 tag 与 package.json 版本一致', tag === `v${pkg.version}`, `tag=${tag || '(无)'} package=${pkg.version}`);

// 2) 规模数字
const files = [];
const walk = async (dir) => {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (['logs', 'memory', '.git', 'node_modules'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (path.basename(full).startsWith('.tmp')) continue;
    if (entry.isDirectory()) await walk(full);
    else if (entry.name !== '.env') files.push(full);
  }
};
await walk(ROOT);
const lineCount = async (list) => {
  let total = 0;
  for (const file of list) total += (await read(path.relative(ROOT, file))).split('\n').length;
  return total;
};
const codeDirs = ['src', 'test', 'examples', 'tools', 'scripts'];
const isCode = (f) => f.split(path.sep).some((p) => codeDirs.includes(p)) || f.endsWith('index.mjs') || f.endsWith('package.json');
const isDoc = (f) => f.endsWith('README.md') || f.endsWith('AGENTS.md') || f.split(path.sep).includes('docs') || f.split(path.sep).includes('kb');
const cl = await lineCount(files.filter(isCode));
const dl = await lineCount(files.filter(isDoc));
const scaleMatch = readme.match(/文件 \| (\d+) 个[\s\S]*?行数 \| (\d+) 行：代码\+测试\+示例 (\d+)、文档 (\d+)/);
add(
  '规模数字（文件 / 总行 / 代码行 / 文档行）',
  Boolean(scaleMatch) &&
    Number(scaleMatch[1]) === files.length &&
    Number(scaleMatch[2]) === cl + dl &&
    Number(scaleMatch[3]) === cl &&
    Number(scaleMatch[4]) === dl,
  scaleMatch
    ? `README=${scaleMatch[1]}个/${scaleMatch[2]}行(${scaleMatch[3]}+${scaleMatch[4]}) 实际=${files.length}个/${cl + dl}行(${cl}+${dl})`
    : 'README 里找不到规模表',
);

// 3) 轨迹事件类型数量
const events = new Set();
for (const rel of ['src/agent.mjs', 'src/trace.mjs', 'src/tools/registry.mjs', 'src/sdk.mjs']) {
  const text = await read(rel);
  for (const match of text.matchAll(/event\(\s*'([a-z_]+)'/g)) events.add(match[1]);
}
const readmeEventCount = Number((readme.match(/轨迹事件类型 \| (\d+) 种/) ?? [])[1]);
add(
  '轨迹事件类型数量',
  readmeEventCount === events.size,
  `README 写 ${readmeEventCount} 种，源码实测 ${events.size} 种`,
);

// 4) README 目录树
const dirBlock = (readme.match(/## 目录\n[\s\S]*?```([\s\S]*?)```/) ?? [])[1] ?? '';
const dirEntries = [...dirBlock.matchAll(/^\s+([\w./-]+\.(?:mjs|md|json))/gm)].map((m) => m[1].trim());
const missing = [];
for (const entry of dirEntries) {
  const candidates = [entry, `src/${entry}`, `test/${entry}`, `examples/${entry}`, `docs/${entry}`, `tools/${entry}`, `scripts/${entry}`];
  let found = false;
  for (const candidate of candidates) if (await exists(candidate)) found = true;
  if (!found) missing.push(entry);
}
add('README「目录」列出的文件都存在', missing.length === 0, missing.length ? `找不到：${missing.join(', ')}` : `${dirEntries.length} 条全部命中`);

// 5) 示例索引
const exampleBlock = (readme.match(/## 示例索引[\s\S]*?(?=\n## )/) ?? [])[0] ?? '';
const listedExamples = [...exampleBlock.matchAll(/`([a-z-]+\.mjs)`/g)].map((m) => m[1]);
const actualExamples = (await fs.readdir(path.join(ROOT, 'examples'))).filter((f) => f.endsWith('.mjs'));
const notListed = actualExamples.filter((f) => !listedExamples.includes(f));
const ghost = listedExamples.filter((f) => !actualExamples.includes(f));
add(
  '示例索引覆盖 examples/ 全部 .mjs',
  notListed.length === 0 && ghost.length === 0,
  `实际 ${actualExamples.length} 个` + (notListed.join(', ') ? `；漏列 ${notListed.join(', ')}` : '') + (ghost.join(', ') ? `；幽灵 ${ghost.join(', ')}` : ''),
);

// 6) 相对链接
const linkTargets = [
  ...(readme.match(/\]\(\.\/([^)#]+)\)/g) ?? []).map((m) => m.slice(3, -1)),
  ...(roadmap.match(/\]\(\.\/([^)#]+)\)/g) ?? []).map((m) => m.slice(3, -1)),
];
const brokenLinks = [];
for (const target of new Set(linkTargets)) if (!(await exists(target))) brokenLinks.push(target);
add('README/ROADMAP 相对链接有效', brokenLinks.length === 0, brokenLinks.length ? `坏链：${brokenLinks.join(', ')}` : `${new Set(linkTargets).size} 个链接有效`);

// 7) 已知限制里可机检的断言
const claims = [
  ['无流式输出（stream:false）', /stream:\s*false/.test(await read('src/llm.mjs'))],
  ['记忆只增不删（无 delete API）', !/async\s+delete|remove\s*\(/.test(await read('src/memory.mjs'))],
  ['预算只按次数（无 token 预算）', !/tokenBudget|maxTokensBudget/.test(await read('src/config.mjs'))],
  ['审计文件不轮转', !/rotate|cleanup|prune/i.test(await read('src/trace.mjs'))],
];
const badClaims = claims.filter(([, ok]) => !ok).map(([name]) => name);
add('「已知限制」机检项仍成立', badClaims.length === 0, badClaims.length ? `已失效：${badClaims.join('；')}` : `${claims.length} 条成立`);

// 8) ROADMAP 无残留「待做」
const stale = [/历史替换 \/ 压缩.*待做|缺口.*待做/, /未与 mini-harness 在线联调/].filter((re) => re.test(roadmap));
add('ROADMAP 无残留「待做」表述', stale.length === 0, stale.length ? '仍有待做措辞' : '已全部改为已完成/下一步');

// 9) 真跑一遍：运行时项数 == 文档声明
const chain = pkg.scripts.test.split(' && ').map((cmd) => cmd.trim().split(' ').at(-1));
let runtimeTotal = 0;
let runtimeFail = 0;
for (const file of chain) {
  const run = spawnSync(process.execPath, [file], { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  const match = run.stdout.match(/合计 (\d+) 项，通过 (\d+) 项，失败 (\d+) 项/);
  if (match) {
    runtimeTotal += Number(match[1]);
    runtimeFail += Number(match[3]);
  } else {
    runtimeFail += 1;
  }
}
const declared = Number((acceptance.match(/合计 \*\*(\d+) 项\*\*/) ?? [])[1]);
add('运行时实测项数 = 文档声明', runtimeTotal === declared && runtimeFail === 0, `实测 ${runtimeTotal} 项 / 失败 ${runtimeFail}，文档 ${declared} 项`);

let fail = 0;
for (const row of rows) {
  if (!row.ok) fail += 1;
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}\n      ${row.detail}`);
}
console.log(`\n合计 ${rows.length} 项核对，通过 ${rows.length - fail}，失败 ${fail}`);
process.exitCode = fail === 0 ? 0 : 1;

// 一次性：Perennial 适配器 PR（用完即删）
const token = process.env.GH_TOKEN;
const BASE = 'https://api.github.com/repos/Qiaozholong/mini-harness';
const H = {
  Authorization: `Bearer ${token}`,
  'User-Agent': 'mini-harness-agent',
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};
const BRANCH = 'feat/perennial-adapter';

const body = [
  '## 改了什么',
  '',
  '- 新增 `examples/perennial-adapter.mjs`：把 Project-Perennial 的五个工具（observe / history / control / read_note / append_note）接到 mini-harness，并跑通宿主循环 `wake → h.run → finish`',
  '- 离线假模型默认运行（不花钱）：演示每期 `observe → control(water 150ml) → append_note`，并打印 token / 缓存命中率 / 估算费用',
  '- `--fast-forward` 可推进到 Perennial 的归档点（第 3 天 / 第 37 天）拿到交接摘要，用来验证 `finish()` 契约',
  '',
  '## 实跑结论（离线，2–3 期）',
  '',
  '- `observe` 返回 Perennial 真实读数（D1 slot0 / 19.5 ℃ / 基质 54%），`control` 写进审计（动作 3 条），`append_note` 落盘 3 条',
  '- 快进 141 个时段拿到 152 字交接摘要 —— 这正是 `h.compact()` 该消费的输入（ROADMAP #1 仍缺）',
  '- **踩到的坑**：宿主用 `?t=` 做 cache-busting import 工具侧 helper 会拿到另一个模块实例，工具侧懒创建第二个 session → 撞「目录非空」。必须用与工具模块相同的解析结果。已写进 AGENTS.md 坑清单与 ROADMAP。',
  '',
  '## 文档',
  '',
  '- ROADMAP：适配器标记完成，四项缺口（compact / audit 通道 / 跨实例预算 / at·every）保留',
  '- README：示例索引加一行（需本地 clone Perennial、不花钱）；目录树补文件',
  '- 版本 0.13.0',
  '',
  '## 验证',
  '',
  '`npm test` 15 套 97 项全绿（meta-acceptance 仍校验文档套件表一致）；`node examples/perennial-adapter.mjs --periods 2` 可复现。',
].join('\n');

const create = await fetch(`${BASE}/pulls`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ title: 'feat(example): Project-Perennial 适配器', head: BRANCH, base: 'main', body }),
});
const pr = await create.json();
if (create.status >= 400) {
  console.log('建 PR 失败', create.status, JSON.stringify(pr).slice(0, 400));
  process.exit(1);
}
console.log(`PR #${pr.number} ${pr.html_url}`);

const merge = await fetch(`${BASE}/pulls/${pr.number}/merge`, {
  method: 'PUT',
  headers: H,
  body: JSON.stringify({
    merge_method: 'squash',
    commit_title: `feat(example): Project-Perennial 适配器 (#${pr.number})`,
    commit_message: '五工具接入 + 宿主循环 + 离线假模型演示；ROADMAP 标记完成',
  }),
});
const merged = await merge.json();
console.log('merge:', merge.status, merged.merged);

const del = await fetch(`${BASE}/git/refs/heads/${BRANCH}`, { method: 'DELETE', headers: H });
console.log('delete branch:', del.status);

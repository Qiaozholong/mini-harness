// 一次性：为费用接口建 PR 并 squash 合并（用完即删）
const token = process.env.GH_TOKEN;
const BASE = 'https://api.github.com/repos/Qiaozholong/mini-harness';
const H = {
  Authorization: `Bearer ${token}`,
  'User-Agent': 'mini-harness-agent',
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};
const BRANCH = 'feat/cost-and-roadmap';

const body = [
  '## 改了什么',
  '',
  '- 新增 `src/cost.mjs`：按 DeepSeek 官方刊例价计算费用（元 / 百万 tokens）',
  '  - `deepseek-flash`：缓存命中 0.02/0.04、未命中 1/2、输出 4/8（空闲/高峰）',
  '  - `deepseek-v4-pro`：0.15/0.30、4.5/9.0、13.5/27.0',
  '  - 高峰 = 北京时间工作日 9–12、14–18；周末与（传入的）节假日按空闲',
  '- `Metrics` 按模型累计用量；`run().cost` 给本次 run；`h.cost()` 给整场报告（合计 tokens、命中率、金额、逐模型拆分）',
  '- 未知模型兜底 flash 价并标 `assumedPricing: true`；`pricingSource` 带官方出处；节假日表需调用方传入',
  '- 新增 `docs/ROADMAP.md`：A–F 现状、Perennial 联调四项缺口（历史压缩 / 审计通道 / 跨实例预算 / at·every）、F 暂缓清单与判定规则',
  '- README 新增「Token 与费用」章节与导航项；版本 0.12.0',
  '',
  '## 验证',
  '',
  '`npm test` — 15 套 97 项全绿，新增 `cost-acceptance.mjs`（8 项：命中率拆分、官方单价计费、峰谷翻倍、北京时间判定、多模型与未知兜底、汇总=逐 run 相加、自定义价、价表快照）。',
].join('\n');

const create = await fetch(`${BASE}/pulls`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ title: 'feat(cost): Token 与费用统计 + ROADMAP', head: BRANCH, base: 'main', body }),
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
    commit_title: `feat(cost): Token 与费用统计 + ROADMAP (#${pr.number})`,
    commit_message: '按官方刊例价计费；run().cost 与 h.cost()；新增 docs/ROADMAP.md',
  }),
});
const merged = await merge.json();
console.log('merge:', merge.status, merged.merged);

const del = await fetch(`${BASE}/git/refs/heads/${BRANCH}`, { method: 'DELETE', headers: H });
console.log('delete branch:', del.status);

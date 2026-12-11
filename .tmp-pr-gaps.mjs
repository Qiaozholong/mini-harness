// 一次性：四项联调能力的 PR（用完即删）
const token = process.env.GH_TOKEN;
const BASE = 'https://api.github.com/repos/Qiaozholong/mini-harness';
const H = {
  Authorization: `Bearer ${token}`,
  'User-Agent': 'mini-harness-agent',
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
};
const BRANCH = 'feat/perennial-gaps';

const body = [
  '## 补齐 Perennial 联调的四个缺口（ROADMAP 二）',
  '',
  '| 缺口 | 实现 |',
  '|---|---|',
  '| 跨期压缩 | `h.compact({ messages, note })`：原地替换历史，自动补回 system，强制 `validateMessages` 配对校验，轨迹记 `compacted`；**同一条轨迹、同一份指标、同一个预算计数器继续用** |',
  '| 审计通道 | `h.audit(kind, payload)` → 写 `<root>/audit/<runId>.jsonl`，`messages` 不变，轨迹只记 `audit_written` 元信息 |',
  '| 跨实例预算 | `createHarness({ budget: { used, limit } })`：多个 harness 共用同一计数器，耗尽后各自停发请求 |',
  '| 定时抽象 | `world.every(interval, fn)` / `world.at(time, fn)`：同步回调、可 `cancel()`、一次性任务自动注销、回调抛错只记 `timerRuns[].error` 不中断推进；`parseDuration` 支持 `90s/30m/2h/1d` |',
  '',
  '## 边界（有意为之）',
  '',
  '- 定时不做 cron 表达式 / 依赖图 / 重试；回调必须同步',
  '- 定时器的回调函数不随快照恢复，恢复后需重新注册（与 `beforeTool` 等钩子同类）',
  '- `compact` 只换历史，不动记忆库与知识库',
  '',
  '## 验证',
  '',
  '`npm test` — **16 套 105 项全绿**（新增 `integration-gaps-acceptance.mjs` 8 项）；`meta-acceptance` 仍校验文档套件表与文件数一致。版本 0.14.0。',
].join('\n');

const create = await fetch(`${BASE}/pulls`, {
  method: 'POST',
  headers: H,
  body: JSON.stringify({ title: 'feat: Perennial 联调四项缺口（compact / audit / 共享预算 / 定时）', head: BRANCH, base: 'main', body }),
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
    commit_title: `feat: Perennial 联调四项缺口 (#${pr.number})`,
    commit_message: 'compact / audit / shared budget / world.at·every',
  }),
});
const merged = await merge.json();
console.log('merge:', merge.status, merged.merged);

const del = await fetch(`${BASE}/git/refs/heads/${BRANCH}`, { method: 'DELETE', headers: H });
console.log('delete branch:', del.status);

# 变更记录

按版本时间正序。`0.x` 阶段每个条目都对应一次验收全绿（数量见各版本行尾）。

| 版本 | 内容 |
|---|---|
| `0.1.0` | CLI + 多轮循环 + 记忆 + 知识库 + 黑盒工具 + 轨迹 + 自测 12 项 |
| `0.1.x` | 修：缺 key 时留下 0 字节空日志；REPL 管道输入丢行（`readline.question` 在非 TTY 下只接第一条） |
| `0.2.0` | 库入口 `createHarness` / `runOnce`、出口指标 `metrics`、`--json`、REPL `/stats`、库接入示例、自测 15 项 |
| `0.3.0` | 实验能力：输入控制（`system` / `messages` / 工具白名单 / 关内置工具、记忆召回、知识库索引）、`afterTool` 干预点、`maxModelCalls` 预算、`logRequests` 完整请求日志；轨迹新增 `request` 事件与 `tool_call_id` / `raw_content` / `intervened` 字段；示例 `temperature-ab.mjs` + 验收 `ab-acceptance.mjs`；自测共 22 项 |
| `0.4.0` | 可复现随机源 `src/random.mjs`（seed 记进轨迹与结果）、黑盒延迟与失败注入受种子控制、批量 A/B `examples/batch-ab.mjs`（配对样本、未触发干预样本单列、输出 `trials.json` + `manifest.json`）、验收 `batch-acceptance.mjs`；自测共 28 项 |
| `0.5.0` | 接口语义澄清（E 项）：工具结果拆成 `callOk` / `inducedFault` / `content` / `environment` 四维 + `outcome` 枚举，`toolStats` 与轨迹同步拆分；声明式工具新增 `sequence` / `onExhausted` / `literalResponse` / `responseFile`（`response` 数组的 round 轮换语义保持不变，配置冲突会被拒绝并记录）；README 补术语约定与 session/run/round/reset 语义；验收 `outcome-acceptance.mjs`；自测共 37 项 |
| `0.6.0` | 执行前策略钩子 `beforeTool`（issue #1）：`allow` / `veto` / `rewrite` 三种动作；veto 不执行工具、构造 `BLOCKED_BY_POLICY` 作为 `role:'tool'` 回灌；`blocked` 作为第五个正交维度（`callOk` 保持 true，不污染 `callFailed`）；轨迹新增 `tool_blocked` / `tool_rewritten`；`blockedCount` 与 `intervenedCount` 并列；`afterTool` 同时收到有效 `args` 与 `originalArgs`；验收 `policy-acceptance.mjs`；自测共 43 项 |
| `0.7.0` | 快照 / 恢复 / 分叉（A 项）：`snapshot()` / `createHarness({ restore })` / `fork({afterRound})`；快照含消息、预算计数、随机流位置、记忆整库、指标、工具调用计数器、配置与「不可恢复清单」；恢复前强制 `validateMessages` 配对校验；验收 `snapshot-acceptance.mjs`；自测共 49 项 |
| `0.8.0` | 关闭两项未验证并补齐 B/D：`http` 真连模式用本地 `node:http` 上游验完 7 项（200/插值/body/500/超时/端口不通/纯文本）；B 项 `world` + 虚拟时钟（观察/动作分离、虚拟与真实耗时分开、随快照恢复、示例 `greenhouse-world.mjs`）；D 项 `memoryMode` / `memoryInjection` / 只读观察者与 `memory_recall`·`context` 事件；验收 `http-acceptance.mjs` / `world-acceptance.mjs` / `memory-acceptance.mjs`；自测共 68 项 |
| `0.8.1` | 关闭最后两项：`tool_create` 产物在**子进程真重启**后仍能复加载（验收 5 项，含重复注册 `NAME_TAKEN`、白名单精确生效）；真实模型批量补到 **n=20/组**并记录统计（A 重测 0/20、B 重测 20/20，tokens 1.83×）；自测共 73 项 |
| `0.9.0` | 处理 issue #3 / #4 / #8：模块工具拿到每实例 `ctx.state`（替代 `globalThis`）、业务失败可用 `__outcome` 表达并从回灌内容剥离、工具加载失败在 `silent:false` 时打印且白名单报错带上具体原因；新增 [AGENTS.md](../AGENTS.md)（agent 快速上手版）；验收 `tool-context-acceptance.mjs`（5 项）；自测共 78 项 |
| `0.10.0` | issue #2：`systemAppend`（只追加不替换，快照可恢复）；issue #7 / #9 / #11：README 加目录、变更记录与验收清单拆到 `docs/`、新增 `meta-acceptance.mjs` 机检「测试一律不调真实模型」且文档套件表与实际文件一致；自测共 82 项 |
| `0.11.0` | issue #5：`deferResolver` + `beforeTool` 的 `defer` —— 挂起期间在 run 内 await 外部决策，approve 则执行、reject 则按策略拦截回灌；无解析器/解析器抛错都走 `intervention_error`，不静默放行；轨迹新增 `tool_deferred` / `tool_deferred_decided`，`run().deferredCount` 与 `blockedCount` 并列；验收 `defer-acceptance.mjs`（4 项）；自测共 89 项 |
| `0.12.0` | Token 与费用统计：`src/cost.mjs`（按 Official 刊例价、峰谷时段、缓存命中/未命中拆分）+ `run().cost` + `h.cost()`；未知模型标 `assumedPricing`、节假日需自行传入；新增 `docs/ROADMAP.md`（A–F 现状 + Perennial 联调四项缺口 + 暂缓清单的判定规则）；验收 `cost-acceptance.mjs`（8 项）；自测共 97 项 |
| `0.13.0` | `examples/perennial-adapter.mjs`：把 Project-Perennial 的五个工具（observe/history/control/read_note/append_note）接到 harness，宿主循环 wake→run→finish 跑通，跨期交接摘要可达；记录「模块单例不能 cache-busting」的坑；ROADMAP 标记适配器完成 |
| `0.14.0` | Perennial 联调四项缺口补齐：`h.compact()` 原地压缩历史（同轨迹/指标/预算，含配对校验）、`h.audit()` 审计通道（写 `audit/<runId>.jsonl`，永不进 messages）、`budget: { used, limit }` 跨实例共享预算、`world.at/every` 虚拟时钟定时（同步回调、可 cancel、抛错不中断）；验收 `integration-gaps-acceptance.mjs`（8 项）；自测共 105 项 |
| `0.14.1` | 文档一致性修复（无代码改动）：README 顶部版本号从 0.9.0 更正为 0.14.1；ROADMAP 第二节从「四项缺口待做」改为已完成并补 0.13/0.14 记录；CHANGELOG 补 0.13.0/0.14.0 两行；README「已知限制」由 14 条更新到 18 条（预算不含费用、`ctx.state`、`compact` 语义边界、定时器不可恢复、审计不轮转、Perennial 仅离线联调），「未做 / 下一步」按当前状态重写；清理误入库的 3 个 `.tmp-pr-*.mjs`，`.gitignore` 增加 `.tmp*` / `tmp/` / `audit/` |
| `0.15.0` | 修 issue #21 / #22 / #23：`fork({afterRound})` 改用**每轮检查点**（跨 run 连续编号，缺检查点明确报错，不再「截断消息 + 套用最新状态」）；快照记录 `memoryMode` / `memoryInjection`，恢复优先「显式 > 快照 > 派生」，旧快照派生结果标 `*Source: derived`；`h.budget()` / `result.budget` / `export()` 统一读 `session.budgetInfo()`；新增 `checkpoint` / `checkpoint_skipped` 轨迹事件；验收 `state-integrity-acceptance.mjs`（12 项）；自测共 117 项 |
| `0.16.0` | 结构性重构（行为不变）：CLI（`src/index.mjs`）改为走 `createHarness`，不再自建 Trace/Memory/Registry/Metrics/Session，SDK 顺带暴露 `config()` 与 `registry`/`memory`/`kb`/`metrics` 供 CLI 复用（#25）；`AgentSession` 支持 `{ config, deps }` 分组构造，扁平写法保持兼容，缺依赖时点名报错（#24）；验收 `cli-assembly-acceptance.mjs`（5 项）+ `session-shape-acceptance.mjs`（5 项）；自测共 127 项 |
| `0.16.1` | 文档一致性检查分两档：`meta-acceptance` 增加「版本号三处一致」与「README 数字与验收表一致」（常驻 `npm test`，毫秒级）；新增 `scripts/check-docs.mjs`（`npm run check:docs`，发版前手动跑，覆盖规模数字、事件数量、目录树、示例索引、链接、「已知限制」机检项，并真跑一遍核项数）；自测共 129 项 |
| `0.16.2` | #29（#21–#24）修复检查点分叉、记忆与提示词恢复、共享预算和工具状态，费用按 run 记账（135 项）。#30–#33 修复独立预算重置与旧快照记忆工具提示。行为变更：`halted` 在额度用尽时立即为真，最后一次请求仍可 `done`，有限额的 `result.budget` 增加 `halted` 和 `localUsed`。共 19 套 138 项 |

## 重新验证

```bash
npm test                                   # 全部套件，离线，不需要 key
node examples/temperature-ab.mjs           # 离线 A/B 对照
node examples/greenhouse-world.mjs         # 虚拟时钟长期任务
```

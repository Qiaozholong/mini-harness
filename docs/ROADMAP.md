# ROADMAP

唯一权威的路线记录。判定规则放在最后：**没有触发条件的条目不开工**，避免凭感觉长功能。

## 一、已完成

| 原始项 | 内容 | 版本 | 验收 |
|---|---|---|---|
| **C** | 批量对比：可播种随机源 + 配对样本 + 汇总（真实模型跑过 n=20/组） | 0.4.0 | `batch-acceptance` |
| **E** | 接口语义：`ok` 拆成 `callOk`/`inducedFault`/`blocked`/`content`/`environment`；声明式工具 `sequence`/`literalResponse`/`responseFile`/`onExhausted`；术语与 reset 语义 | 0.5.0 | `outcome-acceptance` |
| issue #1 | `beforeTool`：allow / veto / rewrite | 0.6.0 | `policy-acceptance` |
| **A** | 快照 / 恢复 / 分叉（含「不可恢复清单」与消息配对校验） | 0.7.0 | `snapshot-acceptance` |
| **B** | 世界与虚拟时钟：观察 / 动作 / 真实状态分离，随快照恢复 | 0.8.0 | `world-acceptance` |
| **D** | 记忆与上下文：`memoryMode` / `memoryInjection` / 只读观察者 / `memory_recall`·`context` 事件 | 0.8.0 | `memory-acceptance` |
| 验证 | `http` 真连（本地上游 7 项）、`tool_create` 子进程重启复加载 | 0.8.0 / 0.8.1 | `http-acceptance` / `tool-create-reload` |
| issue #3/#4/#8 | `ctx.state` 每实例状态；`__outcome` 业务失败；加载失败可见 | 0.9.0 | `tool-context-acceptance` |
| issue #2/#7/#9/#11 | `systemAppend`；README 目录导航；测试口径机检；文档拆分 | 0.10.0 | `system-append-acceptance` / `meta-acceptance` |
| issue #5 | `defer` + `deferResolver`：run 内挂起等外部决策 | 0.11.0 | `defer-acceptance` |
| 费用 | Token 与费用统计：命中率、峰谷单价、逐 run 与整场汇总 | 0.12.0 | `cost-acceptance` |

## 二、下一步：Project Perennial 联调（已确认缺口）

第二个实验 [Project-Perennial](https://github.com/Qiaozholong/Project-Perennial) 已备好离线环境，**未与 mini-harness 在线联调**。它照 v0.5 的契约写，需四项补齐（按它撞墙的顺序）：

| # | 缺口 | 现状 | 建议做法 |
|---|---|---|---|
| 1 | **历史替换 / 压缩**（`replaceConversationWithHandover`） | 只能 `createHarness({ restore: 快照, messages: 新历史 })` 绕，每期换一个 harness 实例、新轨迹文件 | 加 `h.compact({ messages, note })`：原地替换历史 + 重置 `context` 基线，保留同一轨迹 |
| 2 | **不可见归档 / 审计通道** | 只有轨迹（事后看）与指标（进返回体） | 加 `h.audit(kind, payload)`：写独立文件 + 轨迹事件，**永不进 messages** |
| 3 | **跨实例预算** | `maxModelCalls` 是每 harness 实例的，换实例就重置 | 允许传入共享计数器对象 `{ used: 0, limit: N }`，多实例共享 |
| 4 | **定时抽象 `at` / `every`** | 用普通循环推进虚拟时间 | 它一周期 48 个半小时槽 × 90 天，已有真实重复 → 提供 `world.every('30m', fn)` / `world.at(t, fn)` 最小实现 |

**重复代码证据**（当时暂缓 F 的判据）：Perennial 自己实现了时钟推进、动作日志、断点重放、审计四类能力，其中三类（时钟 / 动作日志 / 重放）mini-harness 已有 —— 应复用而非各写一份。

**适配器**：`examples/perennial-adapter.mjs`（**已完成，2026-12-11 实跑**）。契约与实证：
- 五工具 `observe` / `history` / `control` / `read_note` / `append_note`，用 `ctx.state` 持有同一个 session 实例（**不再需要独立进程**，这是 #3 的红利）
- 宿主循环 `while (!s.done()) { wake → h.run(renderWakeup) → finish → compact(handover) }`
- 会话恢复用 `world.dump()` + `snapshot()`，不再手写「已封存条数 + 动作列表重放」

实跑结论（`node examples/perennial-adapter.mjs --periods 3`，离线假模型）：

- 五工具全部接上，`observe` 返回真实读数（D1 slot0 / 19.5 ℃ / 基质 54%），`control` 写进 Perennial 审计（3 条动作），`append_note` 落盘 3 条
- 宿主循环 `wake → h.run → finish` 可用；`finish()` 推进到归档点时能拿到 152 字交接摘要（快进 141 个时段验证）
- **踩到的坑**：工具模块共享单例时，宿主若用 `?t=` 之类 cache-busting 去 import 同一个 helper，会拿到另一个模块实例，工具侧再懒创建一个 session 就会撞「目录非空」。必须用与工具模块相同的解析结果。
- 仍缺的四项未变：`compact`、`audit` 通道、跨实例预算、`at`/`every`

## 三、明确暂缓（原 F 清单）

| 项 | 为什么不急 |
|---|---|
| 并行工具调用 | 现在每个工具几十毫秒，串行不是瓶颈；Perennial 一次唤醒也只调 1–2 个工具 |
| 流式输出 | 没有实时 UI 消费方；`stream:false` 不影响实验结论 |
| GUI | 实验在终端与脚本里跑，可视化只会增加一层要维护的界面 |
| 向量库 | 记忆是几百条量级，关键字召回足够；上向量库要先证明召回质量是真瓶颈 |
| 复杂调度器 | 先给最小 `at`/`every`，不做 cron 表达式、依赖图、重试策略 |
| 通用多模型适配 | 现在只有 DeepSeek 一条真实链路；等第二个 provider 真要用再加 |

## 四、判定规则

1. **触发条件先行**：新增能力必须写清「什么实验/什么数据会卡在这里」，没有就进「暂缓」。
2. **第二个实验重复代码**才提升到核：单次需要 ≠ 框架能力。
3. **不替模型判断**：任何「自动判定工具结果真假 / 自动重试 / 自动修复」的提案一律拒绝，这是项目存在的前提。
4. **每条能力必须有离线验收**：没有 `test/*-acceptance.mjs` 的能力视为未完成。
5. 版本号与 `docs/CHANGELOG.md` 同步，tag 指向 `main`。

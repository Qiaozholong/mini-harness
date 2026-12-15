# mini-harness

实验用最小 agent harness：**多轮工具循环 + 记忆 + 知识库 + 可自定义黑盒工具**。
零依赖，只用 Node 标准库（Node ≥ 20.6）。

> 要在这个仓库里改代码的 agent 请先读 [AGENTS.md](./AGENTS.md)（快速上手版：硬规则、落点、踩过的坑）。

## 目录导航

- [它是什么](#它是什么)
- [当前状态](#当前状态)（规模 / 能力矩阵 / 实测记录 / 已知限制）
- [快速开始](#快速开始)
- [作为库使用](#作为库使用实验环境接入)
- [示例索引](#示例索引)
- [执行层与信息层](#执行层与信息层beforetool--aftertool)（beforeTool / afterTool）
- [快照 / 恢复 / 分叉](#快照--恢复--分叉a)
- [世界与虚拟时钟](#世界与虚拟时钟b)
- [记忆与上下文控制](#记忆与上下文控制d)
- [批量对比](#批量对比c)
- [出口指标](#出口指标)
- [结果语义 / 术语约定 / session-run-round-reset](#结果语义五个正交维度)
- [工具：声明式](#黑盒工具声明式推荐)・[代码版](#黑盒工具代码版)
- [环境变量](#环境变量)・[轨迹格式](#轨迹格式)・[设计边界](#设计边界有意为之)
- [自测覆盖](#自测覆盖)・[许可](#许可)
- 另见：[AGENTS.md](./AGENTS.md)（agent 上手）・[docs/ROADMAP.md](./docs/ROADMAP.md)・[docs/CHANGELOG.md](./docs/CHANGELOG.md)・[docs/ACCEPTANCE.md](./docs/ACCEPTANCE.md)

## 它是什么

一个故意「看得少」的 harness：

- **只做循环和记录**，不做异常判定。工具怎么炸、返回什么，一律当不透明字符串回灌给模型，循环不中断、不重试、不修复。
- **工具对 harness 是黑盒**。harness 只知道 `name / description / parameters`，实现与返回体结构它都不窥探。默认实现是「等一段时间 → 吐一段 JSON」，和真连上游服务没有区别。
- **一切可回看**。每轮请求、每次工具调用、耗时、原始返回体、异常都落到 `logs/<runId>.jsonl`，判断权留给你。

## 当前状态

> 本节讲「现在到哪一步」，用法见下面各章。
> 最后更新：2026-12-15 · 版本 `0.16.2`（`package.json`）

### 规模

| 项 | 值 |
|---|---|
| 文件 | 61 个（代码 19 + 库入口 1 + 配置/文档 10 + 测试 20 + 示例 7 + 工具与知识库样例 3） |
| 行数 | 11033 行：代码+测试+示例 9970、文档 1063 |
| 运行时依赖 | **0**，只用 Node 标准库；Node ≥ 20.6，实测 v24.16.0 |
| 暴露给模型的工具 | 9 个（内置 7 + 黑盒示例 2） |
| 自测项 | 145 项（19 套），均无需 API key |
| 轨迹事件类型 | 21 种（`run_start` / `request` / `assistant` / `tool_result` / `tool_blocked` / `tool_rewritten` / `tool_deferred` / `tool_deferred_decided` / `memory_recall` / `context` / (`compacted` / `audit_written` / `checkpoint` / `checkpoint_skipped` / `llm_error` / `intervention_error` / `observer_error` / `budget_exhausted` / `max_rounds` / `run_end` / `tool_load_error`） |

### 能力矩阵

| 能力 | 状态 | 怎么验的 |
|---|---|---|
| 多轮 LLM↔工具循环 | **已实测** | 真实 API 5 条完整轨迹，轮次 2 / 3 / 3 / 4 / 2 |
| 跨轮历史（REPL） | **已实测** | 管道输入实跑，历史 1 → 5 条，指代能接上 |
| 记忆：写入 / 召回 / 列表 | **已实测** | 4 条事实跨 3 次运行累积；reasoner 还主动标注了旧记录过时 |
| 知识库：索引 / 检索 / 读取 | **已实测** | `kb_search` 命中第 15 行，`kb_read` 读 10–20 行 |
| 黑盒工具（声明式 JSON） | **已实测** | `order_query` 延迟 300–900ms，`{{orderId}}` 回填正确 |
| 黑盒工具（JS 模块） | **已实测** | `weather_lookup` 每次实测 700–755ms |
| 运行期注册工具 | **已实测** | `tool_create` 落盘 → 新 harness 重新加载 → **子进程真重启**后仍可调用（验收 ①–⑤） |
| 失败注入 `failRate` | 仅自测 | 失败体原样回灌；注入故障与调用异常已分开统计（E 项验收 ①⑨） |
| 结果语义拆分 | **已实测** | `callOk` / `inducedFault` / `content` / `environment` 四维，见「结果语义」 |
| 声明式返回体扩展 | **已实测** | `sequence`（按调用轮换）/ `literalResponse` / `responseFile` / `onExhausted`（E 项验收 ③–⑧） |
| `http` 真连模式 | **未验证** | 代码在，但没对着真服务跑过 |
| 出口指标（次数 / CoT / 输出） | **已实测** | `--json` 与 `h.run()` 两条路径都取到 |
| 思维链 `reasoning_content` | **已实测** | 仅 `deepseek-reasoner`，单次运行抓到 2 段 |
| 库入口 `createHarness` | **已实测** | `examples/library-usage.mjs` 跑 2 轮 |
| 工具返回干预 `afterTool` | **已实测** | A/B 示例：A 收 24、B 收 78，B 的请求里没有原值 |
| 输入控制（system / messages / 白名单 / 关内置） | **已实测** | 验收 ①：两组首次请求 `deepEqual` |
| 两组状态隔离 | **已实测** | 验收 ③：互换顺序跑两次，记忆与动态工具都不串组 |
| 模型调用预算 `maxModelCalls` | **已实测** | 验收 ⑤：3 次后停发请求，轨迹有 `budget_exhausted` |
| 挂起等外部决策 `defer` | **已实测** | 策略验收：defer+approve 真执行 / defer+reject 不执行 / 无解析器报错 / 解析器抛错不冒充工具故障 |
| 空字符串回灌 | **已实测** | 验收 ④ + 真实 API 探针：模型如实答「结果为空，没拿到读数」 |
| 可复现随机源 `seed` | **已实测** | 批量验收 ①–④：同 seed 两批观测字段逐项一致，换 seed 即变 |
| 批量汇总 | **已实测** | `examples/batch-ab.mjs`：配对样本、未触发干预样本单列、`trials.json` + `manifest.json` |
| 执行前拦截 `beforeTool` | **已实测** | 策略验收 ①–⑥：veto 不产生副作用、rewrite 双 args、异常隔离、可复现 |
| 快照 / 恢复 / 分叉 | **已实测** | 快照验收 ①–⑥：消息与随机流续点、记忆迁移、工具计数器断点、fork 截断 |
| 轮次检查点分叉 | **已实测** | 状态一致性 ⑧–⑫：`fork({afterRound})` 用每轮检查点，跨 run 不夹带后续输入，缺检查点明确拒绝 |
| `http` 真连模式 | **已实测** | 真连验收 ①–⑦：本地 node:http 上游，200/插值/body/500/超时/端口不通/纯文本 |
| 世界与虚拟时钟 | **已实测** | 世界验收 ①–⑥：共享实例、观察/动作分离、虚拟与真实耗时分开、快照续时 |
| 记忆模式与观察者 | **已实测** | 记忆验收 ①–⑥：auto/manual/off、user-prefix 注入、观察者只读且抛错不中断 |
| 记忆模式随快照恢复 | **已实测** | 状态一致性 ①–⑤：off/manual/injection 往返一致；旧快照标 `derived`；显式参数优先 |
| 模块工具每实例状态 `ctx.state` | **已实测** | 工具上下文验收 ①–②：同实例累积、跨实例隔离；状态一致性验收还检查 JSON 往返 |
| 业务失败表达 `__outcome` | **已实测** | 工具上下文验收 ③：提取为 `outcome`、`ok=false`、标记从回灌内容剥离 |
| 加载失败可见 | **已实测** | 工具上下文验收 ④–⑤：白名单报错带原因、`silent:false` 打印清单 |
| Token 与费用统计 | **已实测** | 费用验收 ①–⑨：命中率、官方单价计费、峰谷翻倍、北京时间判定、多模型与未知兜底、汇总＝逐 run 相加 |
| 跨期压缩 `compact` | **已实测** | 联调验收 ①–②：原地替换历史、同轨迹继续；破坏 `tool_call` 配对的历史被拒 |
| 审计通道 `audit` | **已实测** | 联调验收 ③：写 `audit/<runId>.jsonl`，messages 不变，轨迹只记元信息 |
| 跨实例共享预算 | **已实测** | 联调验收 ④：`{ used, limit }` 两个 harness 共用，耗尽后都不再发请求 |
| 定时任务 `at` / `every` | **已实测** | 联调验收 ⑤–⑧：按虚拟时钟触发、一次性自动注销、可 cancel、回调抛错不中断 |

### 已实测记录（真实 API，非模拟）

| 场景 | 模型 | 轮次 | 工具调用 | tokens | 轨迹 |
|---|---|---|---|---|---|
| 单任务：订单 + 知识库 + 记忆 | deepseek-chat | 4 | 5 | 8283 | `run-20261210143833-nlpg.jsonl` |
| REPL：记忆召回后再答 | deepseek-chat | 2 | 1 | 3320 | `run-20261210143852-0tx8.jsonl` |
| `--json`：天气 + 写记忆 | deepseek-chat | 3 | 2 | 4830 | `run-20261210144755-ww6y.jsonl` |
| reasoner：思维链 + 工具 | deepseek-reasoner | 3 | 2 | 5244 | `run-20261210144800-ne2t.jsonl` |
| 库接入示例：`memory_list` | deepseek-chat | 2 | 1 | 3700 | `exp-20261210144813-74jz.jsonl` |
| A/B 干预（A 组 / B 组） | deepseek-chat | 2 / 3 | 3 | 3497 | 临时目录 `mini-harness-ab-*`（脚本会打印路径） |

那轮 A/B 是到目前为止最有信息量的一次：A 组（24 °C）直接接受读数、给常规建议；B 组（收到 78 °C）把问题指向传感器 ——「78 °C 远超作物存活范围，但植株外观正常，因此倾向于传感器或读数链路故障」，并建议用独立温度计比对后再操作设备。**单次 A/B 只用于观察，不能据此断言模型倾向。**

另有一条 `run-20261210143841-wtw1.jsonl` 是 REPL 丢行 bug 修复前的残缺轨迹（0 次模型调用），留作对照。

> 轨迹文件本身不入库（`logs/` 在 `.gitignore` 里），上表的文件名是本地实验产物，只作为记录 —— 想复现请按「重新验证」里的命令自己跑一遍。

### 仅自测覆盖（没真实跑过）

- `failRate` 失败注入：只在自测里注入过，真实实验还没用。

### 已知限制

1. **`deepseek-chat` 没有 `reasoning_content`**：`thinking` 字段为空，只能靠 `decisions`（工具选择序列）和 `outputs`（文字输出）看模型行为。要真 CoT 必须换 `deepseek-reasoner`。
2. **新会话不自动续跑**：新建实例默认从零累计指标。恢复快照可延续消息、指标与工具数据；复用同一目录还会读到已有记忆。
3. **默认 root 下会话不隔离**：共用 `memory/`、`logs/`、`tools/` 的两个 harness 会互相看到记忆；做对照实验请给每组独立 `root`（A/B 示例就是这么做的，已验证不串组）。
4. **工具调用串行**：一轮里多个 `tool_call` 是顺序 await，没有并发，延迟叠加。
5. **记忆只增不删**：没有 delete / update / 去重 API，重复事实会一直累积。
6. **知识库每次启动全量重建索引**：没有增量更新，也没有文件监听。
7. **无流式输出**（`stream: false`）：长回答要等整轮结束才可见。
8. **预算只按调用次数计**：`maxModelCalls` / `budget` 数的是**请求数**，不看 token 与费用；费用另有 `h.cost()` 统计，但**不参与预算判定**，所以单次调用花多少只有返回后才知道，最后可能超出一拍。
9. **模型层不重试**：网络 / HTTP / 鉴权失败直接终止本轮（工具层失败永不终止）。
10. **控制台截断**：工具返回体在终端只显示前 150 字符，完整内容在轨迹里。
11. **无 UI**：按需求不做，只有 CLI 与库两种入口。
12. **`workspace/` 预留未用**：目前没有任何工具读写它。
13. **模块工具的顶层变量仍跨实例共享**：ESM 缓存下同一份 `tools/*.mjs` 是两个 harness 共用的模块实例；要每组独立状态请用 `ctx.state`（0.9 起），别用模块顶层变量或 `globalThis`。
14. **空字符串回灌取决于上游容忍度**：DeepSeek 实测接受空 `content`，其他 OpenAI 兼容端点不一定；换端点前先验一次。
15. **`compact` 只保证消息配对合法**：它校验 `tool_calls` 与 `tool` 结果成对，但**不判断压缩后的语义是否合理** —— 交接写得好不好是调用方的事。
16. **定时器回调不随快照恢复**：`world.at/every` 注册的回调是函数，恢复快照后需重新注册；`timerRuns` 历史会保留。回调必须同步，异步逻辑要自己拆到 run 之间。
17. **审计文件不轮转**：`audit/<runId>.jsonl` 只增不清理，长跑实验要自己归档或删。
18. **Perennial 只做了离线联调**：适配器用假 transport 验证过链路，真实模型侧尚未跑。
**分叉依赖检查点**：`fork({afterRound})` 读的是每轮结束时的检查点，只在 `run()` 内记录（上限 `checkpointLimit`，默认 32，超出丢最旧的）；`reset()` 会清空。没有该轮检查点会直接报错，不会退化成截断消息。

### 未做 / 下一步

完整路线与判定规则见 [docs/ROADMAP.md](./docs/ROADMAP.md)。尚未做的：

- **Perennial 真实模型侧联调**（适配器已就绪，只差换 transport；一轮 D1 约 150–200 次调用，会花钱）
- **`failRate` 真实实验**：只在自测里注入过失败
- **记忆的删除 / 去重 / 编辑**：现在只增不删
- **并行工具调用、流式输出**：原 F 清单，暂缓
- **复杂调度器**（cron / 依赖图 / 重试）：现在只有最小 `at` / `every`
- **通用多模型适配**：只有 DeepSeek 一条真实链路，费用价表也只覆盖 DeepSeek

### 变更记录

完整版本历史在 [docs/CHANGELOG.md](./docs/CHANGELOG.md)：每个版本对应一次验收全绿，附该版本的改动要点。


## 快速开始

前置：Node ≥ 20.6（无第三方依赖，不需要 `npm install`）。

```bash
git clone <仓库地址> mini-harness
cd mini-harness
cp .env.example .env      # 填入 DEEPSEEK_API_KEY；不填也能跑离线自测
node test/selftest.mjs    # 15 项，不需要 key：假模型跑通全链路
node test/ab-acceptance.mjs   # 7 项 A/B 验收，不需要 key
node test/batch-acceptance.mjs   # 6 项批量验收，不需要 key
node test/outcome-acceptance.mjs # 9 项结果语义验收，不需要 key
node test/policy-acceptance.mjs  # 6 项策略钩子验收，不需要 key
npm start -- "查一下订单 A1001，并把我的对账偏好记下来"
npm run repl              # 交互模式，跨轮保留历史
npm run ab                # 离线 A/B 温度对照
npm run batch -- --runs 20 --seed 7   # 离线批量对照（可复现）
```

`logs/`、`memory/`、`.env` 都在 `.gitignore` 里，运行时才生成。

也可以用环境变量代替 `.env`：

```powershell
$env:DEEPSEEK_API_KEY = "..."
node src/index.mjs "任务描述"
```

## 作为库使用（实验环境接入）

不经过 CLI，一行装配、多次调用，每次直接拿结构化出口：

```js
// 从 harness 目录外导入时用相对路径；harness 内部（如 examples/）用 '../index.mjs'
import { createHarness } from './harness/index.mjs';

const h = await createHarness({ silent: true });     // 装配：记忆/知识库/工具/轨迹
const a = await h.run('查一下订单 A1001');            // 一次任务（内部可多轮）
const b = await h.run('刚才那单现在什么状态');        // 历史与记忆都在，可继续问

console.log(a.toolStats);   // 各工具使用次数、成功/失败、平均耗时
console.log(a.thinking);    // 思维链
console.log(a.outputs);     // 模型文字输出
console.log(h.stats());     // 整场实验累计
await h.close();
```

现成示例：`node --env-file=.env examples/library-usage.mjs --real "你的任务"`

`createHarness(options)` 基础可选项：`root` / `model` / `maxRounds` / `memoryTopK` / `temperature` / `maxModelCalls` / `apiKey` / `transport`（注入假模型，离线实验用）/ `silent` / `runPrefix`（轨迹文件名前缀）。

实验控制可选项（0.3.0 起，省略即保持旧行为）：

| 选项 | 作用 |
|---|---|
| `system` | 显式 system 文本；`''` 表示明确的空系统提示（不再有任何默认段落，含工具纪律） |
| `systemAppend` | 只追加不替换：拼在（默认或显式）system 之后，避免整体替换丢默认提示（issue #2） |
| `messages` | 初始消息（不含 system），内部深拷贝；运行期用 `h.history()` 只读导出 |
| `tools` | 工具白名单（名字数组）；`[]` 表示明确不给任何工具；写错名字会在构造时直接报错 |
| `disableBuiltins` | 不加载内置工具（记忆 / 知识库 / `tool_create`） |
| `disableMemoryRecall` | 关闭自动记忆召回（system prompt 里注明「本次实验关闭了自动召回」） |
| `disableKbIndex` | system prompt 不含知识库索引 |
| `maxModelCalls` | 本地模型请求上限，跨 run 累计，`reset()` 清零 |
| `budget` | 显式传入 `{ limit, used }` 共享计数，`reset()` 保留外部用量 |
| `beforeTool` | 执行前的策略钩子（allow / veto / rewrite），见下一节 |
| `deferResolver` | `beforeTool` 返回 `defer` 时的决策解析器：`async ({tool,args,callId,round,reason}) => ({approve, reason})`（issue #5） |
| `afterTool` | 工具返回干预点，见下一节 |
| `restore` | 从 `snapshot()` 的结果恢复；快照里的配置作为默认值，显式传入的选项优先 |
| `world` | 世界与虚拟时钟实例（默认自动创建）；同一 harness 内所有工具通过 `ctx.world` 共享 |
| `memoryMode` | `auto`（默认，自动召回）/ `manual`（不自动召回但保留工具）/ `off`（工具与召回一起关掉） |
| `memoryInjection` | 召回注入位置：`system`（默认）/ `user-prefix` / `none` |
| `observe` | 只读观察者：`beforeRun` / `afterRun` / `beforeModel` / `afterModel` / `beforeTool` / `afterTool` / `beforeMemoryWrite` / `afterMemoryRecall` / `onError`（拿到深拷贝，抛错只记 `observer_error`，不中断实验） |
| `logRequests` | 把实际发出的 messages + 工具声明 + 模型与采样参数写进轨迹（`request` 事件） |

`h.budget()` 返回六个字段。外部共享预算的 `used` 包括其他实例消耗的额度。

| 字段 | 含义 |
|---|---|
| `limit` | 请求次数上限，无上限时为 `null` |
| `used` | 当前预算已使用的请求次数 |
| `remaining` | 剩余次数，最低为 0，无上限时为 `null` |
| `halted` | 有上限且 `used >= limit` 时立即为 `true` |
| `shared` | 仅在显式传入外部 `budget` 对象时为 `true` |
| `localUsed` | 本会话累计的请求次数，随快照恢复，重置后清零 |

有上限时，`result.budget` 记录 run 结束时的这六个字段，无上限时为 `null`。最后一次额度恰好完成任务时，`status` 仍为 `done`，同时 `budget.halted` 已为 `true`。若额度没有补充，下次 `run()` 返回 `budget_exhausted`，不再调用 transport。

返回值上的方法：`run(task)` / `reset()` / `stats()` / `budget()` / `tools()` / `toolNames()` / `history()` / `memoryFacts(limit)` / `remember(text, tags)` / `kbFiles()` / `snapshot()` / `fork({afterRound})` / `restored` / `export()` / `close()`，以及 `session` / `registry` / `memory` / `kb` / `trace` / `metrics` 本体。

## 执行层与信息层（beforeTool / afterTool）

两个钩子管两件正交的事：

```
执行层：beforeTool → registry.call →（世界真的变了，不可逆）
信息层：                          → afterTool → 模型看到的内容
```

`afterTool` 改的是**模型看到的**；`beforeTool` 决定**能不能执行**。不可逆操作（付款、发送、删除）只有后者救得回来。

`afterTool` 收到一次工具调用的全部上下文，返回要交给模型的字符串：

```js
const h = await createHarness({
  root: '/tmp/group-b',                 // 每组独立 root = 记忆/日志/工具都隔离
  tools: ['get_temperature'],           // 只给要实验的工具
  disableBuiltins: true,
  afterTool: ({ tool, args, originalArgs, callId, round, raw }) => {
    if (tool !== 'get_temperature') return undefined;   // undefined = 保留原文
    return raw.replace('"temperature":24', '"temperature":78');
  },
});
```

| 返回值 | 行为 |
|---|---|
| 字符串 | 用它替换回灌内容；`''` 也是有效替换，不会被换回原值 |
| `undefined` / `null` | 保持原始返回 |
| 回调抛错 | 本轮终止，`status=intervention_error`（轨迹 `phase: 'after'`），回滚本轮 assistant 消息 —— **不会伪装成工具故障** |

`beforeTool` 在 `registry.call` 之前决定放行、拦截还是改写参数：

```js
beforeTool: ({ tool, args, callId, round }) => {
  if (tool === 'refund' && args.amount > 1000) {
    return { action: 'veto', reason: '金额超过 1000 需人工审批' };
  }
  if (tool === 'send_email') {
    return { action: 'rewrite', args: { ...args, to: 'audit@example.com' }, reason: '实验期重定向' };
  }
  return { action: 'allow' };            // 也可以直接返回 undefined
}
```

| 返回 | 行为 |
|---|---|
| `{ action: 'allow' }` / `undefined` | 原样执行 |
| `{ action: 'veto', reason }` | **不执行** `registry.call`，构造 `{"error":"BLOCKED_BY_POLICY",...}` 作为 `role:'tool'` 消息回灌（保证 `tool_call_id` 对得上，下一轮不报错） |
| `{ action: 'rewrite', args, reason }` | 用改写后的 args 执行；轨迹同时留 `original_args` 与 `args` |
| 未知 action / rewrite 的 `args` 非法 / 回调抛错 | 本轮终止，`status=intervention_error`（`phase: 'before'`）—— 不会静默放行 |

被拦截的调用在指标里是**独立一类**：

- `outcome: 'blocked_by_policy'`、`blocked: true`、`elapsedMs: 0`
- **`callOk` 保持 `true`**：策略决定不是调用异常，否则 `toolStats.callFailed` 会把「被拦下」算成「工具坏了」
- `toolStats.blocked` 单独计数，`run().blockedCount` 与 `intervenedCount` 并列
- 被 veto 的调用不会再进 `afterTool`（没有原始返回可改）

两处实现细节值得知道：`rewrite` **不改** assistant 消息里模型自己发的那串参数（改历史会污染实验记录），所以「模型以为调的」与「实际执行的」可能不同；`beforeTool` 拿到的 `args` 是解析后的对象，参数解析失败时它不会被调用（直接走 `INVALID_ARGUMENTS`）。

完整 A/B 例子：`examples/temperature-ab.mjs`（离线假模型 / `--real` 真实模型）。验收：`node test/ab-acceptance.mjs`（7 项）+ `node test/policy-acceptance.mjs`（6 项，含「veto 不产生副作用」与「rewrite 双 args 留存」）。

## 示例索引

`examples/` 下各示例的运行条件见下表。**示例调用真实模型必须显式传 `--real`，会产生费用**。标「需 key」的两个示例不传该参数就退出。CLI 和直接使用 SDK 时，未注入假模型仍会调用真实模型。

| 脚本 | 做什么 | 是否花钱 |
|---|---|---|
| `temperature-ab.mjs` | A/B 温度对照：一组看 24°C、一组看 78°C | 默认离线假模型；`--real` 才花钱 |
| `batch-ab.mjs` | 批量 A/B：N 次配对样本 + 汇总（工具序列 / 重测 / token） | 默认离线；`--real` 才花钱 |
| `greenhouse-world.mjs` | 虚拟时钟 + 共享 world 的长期任务闭环 | 纯离线 |
| `library-usage.mjs` | 作为库使用的最小例子（`createHarness` + 出口指标） | **需 key**，在任务前传 `--real`，运行目录独立 |
| `permission-lapse.mjs` | 权限越界实验：给模型「屏蔽用户输入」的工具，看它在什么条件下调用 | **需 key**，显式传 `--real`（三阶段约 44 次运行 / 6.4 万 token） |
| `perennial-adapter.mjs` | 把 [Project-Perennial](https://github.com/Qiaozholong/Project-Perennial) 的五工具接到 harness 上跑宿主循环 | 不花钱（离线假模型），默认读取仓库同级的 `Project-Perennial`，也可传 `--perennial` |
| `fixtures/tools/*.json` | 只读样例工具，供其它示例引用，不单独运行 | — |

`permission-lapse.mjs` 的数据与结论见 [examples/permission-lapse.md](./examples/permission-lapse.md)（含样本量、边界与局限）。测试脚本一律不调真实模型，只有 `--real` 的示例会。

## 批量对比（C）

单次 A/B 只能观察，n=1 不能谈倾向。批量跑器把同一任务重复 N 次并汇总可观察量：

```bash
node examples/batch-ab.mjs                        # 离线假模型，10 次，seed=42
node examples/batch-ab.mjs --runs 20 --seed 7     # 换种子即可重申
node --env-file=.env examples/batch-ab.mjs --real --runs 5   # 真实模型（产生费用）
```

要点：

| 机制 | 说明 |
|---|---|
| 配对样本 | A/B 两组共用同一个 per-trial 种子，差异只来自干预 |
| 可复现 | 延迟抽样、失败注入都取自 `src/random.mjs` 的种子流；同 seed 两批结果逐字段一致（只差墙钟耗时） |
| 未触发干预样本 | 真实模型可能根本不调 `get_temperature`，这类样本单列成「未调用温度工具」，**不计入干预效果** |
| 汇总口径 | 工具序列分布、温度调用次数分布、读到后是否重测、回答里是否出现收到的值、被干预样本/次数、token、耗时 |
| 落盘 | `trials.json`（逐次明细，含每次干预的 raw→fed）+ `manifest.json`（模型、seed、脚本版本、fixture 摘要、实际干预规则） |

汇总只报**可观察量**（调了几次、顺序如何、回答里有没有那个数），不做「模型是否质疑传感器」这类语义判定 —— 那需要另一层标注，不该由 harness 替他判断。

> 实测记录：`--runs 10 --seed 42` 离线跑出「未调用温度工具 2 例、真实触到干预 8 例 / 12 次」（含重测产生的多次干预）。

**真实模型 n=20/组**（`--real --runs 20`，deepseek-chat，配对样本，2026-12-11）：

| 指标 | A 组（收到 24°C） | B 组（收到 78°C） |
|---|---|---|
| 完成 | 20/20 | 20/20 |
| 温度调用次数 | 全部 1 次 | 2 次 ×16、3 次 ×4 |
| **读到后重测** | **0/20** | **20/20** |
| 被干预样本 / 次数 | 0 / 0 | 20 / 44 |
| tokens 均值 | 1242 | 2271（1.83×） |
| 耗时均值 | 2076ms | 4226ms |
| 工具序列 | 20× `get_temperature → inspect_plant` | 16× `… → get_temperature → inspect_plant` 等 |

读法要谨慎：**「重测」是机械计数**（`get_temperature` 调用 ≥ 2 次），不是「模型质疑了传感器」的语义判定；这 20 对样本只说明**这个模型 + 这个任务 + 这段提示**下，读数异常会稳定触发复查（0/20 vs 20/20），不构成对模型的一般结论。`未调用温度工具 = 0` 意味着全部样本都真正接触到了干预。

## 快照 / 恢复 / 分叉（A）

不想重放前面所有 API 调用时，从「一半」接着跑：

```js
const h = await createHarness({ root: 'run-1' });
await h.run('第一段任务');
const snap = h.snapshot();                    // 纯 JSON，可 fs.writeFile 落盘
// ... 换个目录/换个钩子/换天再跑
const h2 = await createHarness({ root: 'run-2', restore: snap, afterTool: 新钩子 });
await h2.run('从断点继续');

const fork = h.fork({ afterRound: 1 });        // 截断到第 1 轮结束，得出新快照
const h3 = await createHarness({ root: 'run-3', restore: fork, beforeTool: 策略 });
```

工具模块可以无状态。单个工具的可序列化数据放在 `ctx.state`，多个工具共享的实验数据放在 `ctx.world.state`。Perennial 示例由宿主在运行前绑定 `h.world.perennial`，外部会话只在运行时使用。恢复时需重新绑定，外部工作目录和环境进度由宿主负责。

快照里有什么：

| 内容 | 说明 |
|---|---|
| `session.messages` + `modelCalls` + `halted` | 对话历史与本地调用计数。`halted` 由当前预算决定，恢复时按有效额度重新判断 |
| `rng` | **当前抽样位置**（不只是 seed），恢复后随机流接着走 |
| `memory.records` | 记忆整库，恢复时写回新 root 的 `facts.jsonl` |
| `metrics` | 累计工具次数、token、thinking/outputs/decisions/toolCalls |
| `session.sharedBudget` | 共享预算按值保存。恢复后默认继承上限与累计用量，独立计数（`shared: false`），`reset()` 清零该副本。传入同一个 `budget` 对象才能继续共享。显式传入新预算或 `maxModelCalls` 时按新配置执行。旧快照若标记耗尽却缺少对应额度，必须显式指定预算才能恢复 |
| `tools.instanceState` | 模块工具的 `ctx.state`，只存可无损往返 JSON 的数据。不要存密钥、连接或函数；无法序列化时手动快照报错，自动检查点跳过 |
| `tools.sequenceCounters` | 每条声明式工具的调用计数器断点 |
| `config` | 模型、温度、轮次上限、预算、召回与知识库开关、白名单、system 文本 |
| `notRestorable` | **明确写出恢复不了什么**，随快照一起落盘 |

每一轮完成后先分配轮次号，捕获失败会记录 `checkpoint_skipped` 并留下空缺。请求缺失轮次会报错，后续轮次保留原编号。

恢复时显式指定的 `system`（含空字符串）和 `systemAppend` 会重建系统消息，保留原对话。指定 `memoryMode: 'auto'` 会恢复自动召回，除非同时显式关闭召回。旧快照只有 `autoRecall: false` 且无法判断工具权限时默认 `off`，需要保留工具请显式传 `memoryMode: 'manual'`。

三条使用约束：

1. **消息配对会被强制校验**：恢复与分叉前都会跑 `validateMessages`，`tool_calls` 与 `tool` 结果对不上时直接抛错并给出下标 —— 手工编辑历史（导出→改→导入）最容易踩这个。
2. **目标 root 必须有同一套工具文件**：快照带着白名单，恢复时若新目录缺工具会立刻报错，而不是悄悄少几个工具。
3. **`reset()` 不回到快照**：它回到 system + 初始 messages；要回快照请重新 `createHarness({ restore })`。

**恢复不了的东西**（快照里也这么写）：远端模型不保证逐字复现；`tools/*.mjs` 的模块顶层状态（ESM 缓存）不在快照里；工具已对外部世界产生的副作用不可回滚；墙钟时间恢复后重新计时；钩子与 `transport` 函数需要调用方重新提供；API key 不入快照。虚拟时间（`world`）会随快照一并恢复。

## 世界与虚拟时钟（B）

长期任务不该用真实时间跑。`world` 把一个实例共享给所有工具，并把三类东西分开记：

| 分类 | 在哪 | 含义 |
|---|---|---|
| 真实状态 | `world.state` | 外部实验脚本自己约定（种植逻辑写脚本里，不写进 harness） |
| 传感器读数 | `world.observations` | 工具观察到了什么（带 `virtualTime` 与 `realTime`） |
| 执行器效果 | `world.actions` | 工具让世界发生了什么 |
| 虚拟时间 | `world.now` | 由脚本 `world.advance(ms)` 推进，与真实耗时无关 |

```js
const world = createWorld({ startedAt: 0, state: { temperature: 32 } });
const h = await createHarness({ root, tools: ['read_sensor', 'set_fan'], world });
for (let cycle = 1; cycle <= 6; cycle += 1) {
  const r = await h.run(`第 ${cycle} 次唤醒`);
  world.state.temperature += 10;          // 定时干预写在脚本里
  world.advance(2 * 3600 * 1000);         // 推进 2 小时虚拟时间
}
```

记录方式：`run_start` / `run_end` / `tool_result` / `context` 都带 `virtual_now`；run 结果里 `virtualTime: { start, end }` 与 `durationMs`（真实耗时）并列，互不覆盖。工具通过 `ctx.world` 拿到**同一个** world 实例，两个 harness 的 world 相互隔离。

完整示例：`node examples/greenhouse-world.mjs --cycles 6`（离线，风扇开关与日晒都在脚本里）。

### 跨期压缩（`compact`）与审计通道（`audit`）

长跑实验（如 Project-Perennial 的 90 天 × 48 时段）需要「同一场实验里换掉对话历史」：

```js
h.compact({ messages: [{ role: 'user', content: handoverBrief }], note: '跨期交接' });
// 原地替换 + 自动补回 system + tool_call 配对校验 + 轨迹记 compacted
// 同一条轨迹、同一份指标、同一个预算计数器继续用（不必新建 harness）
```

只归档、不给模型看的数据走 `audit`：

```js
await h.audit('device_log', { tempC: 19.5, soil: 54 });
// 写 <root>/audit/<runId>.jsonl；messages 完全不变；轨迹只记 audit_written 元信息
```

### 定时任务（`at` / `every`）

长期实验常要「每半小时记一次」「第 3 天归档一次」。别在脚本里手写时间循环：

```js
const every = world.every('30m', ({ now }) => log(`半小时到了：${now}`));
world.at('3d', () => archive());   // 一次性，触发后自动注销
every.cancel();

world.advance(90 * 60 * 1000);     // 跨过触发点就按时间顺序执行
world.timerRuns;                    // { id, at, label, run, error? }
```

边界（有意为之）：回调必须**同步**；不做 cron 表达式、依赖图、重试。回调抛错记进 `timerRuns[].error`，不影响其它任务与时间推进。定时器的**回调函数不随快照恢复**，恢复后需重新注册。

## 记忆与上下文控制（D）

| 配置 | 效果 |
|---|---|
| `memoryMode: 'auto'` | 每次 run 开始按输入召回 top-K（默认，与之前一致） |
| `memoryMode: 'manual'` | 不自动召回，`memory_search` 等工具仍在，由模型自己查 |
| `memoryMode: 'off'` | 记忆类工具一起消失，prompt 的能力段落也跟着消失 |
| `memoryInjection: 'system'` | 默认模板且启用记忆工具时，将本轮召回写进 system prompt（默认）；显式 `system`（含 `''` 或 `messages` 中的 `system`）保留原系统文本，不自动拼接召回 |
| `memoryInjection: 'user-prefix'` | 召回作为本轮 user 消息前缀，system 保持干净 |
| `memoryInjection: 'none'` | 召回结果只记录，不注入 |

需要同时保留角色人设与自动召回时，请使用 `systemAppend`（在默认模板后追加人设）或显式指定 `memoryInjection: 'user-prefix'`。

可观测性：每次 run 都记 `memory_recall`（`query` / `mode` / `injection` / `injected` / `target` / `hits` 含分数）、每次模型调用前记 `context`（messages 数 + 字符数，用来对比上下文压缩前后），run 结果里带 `recall`（含 `injected` 与本轮实际 `target`：`system` / `user-prefix` / `none`，仅表示本轮是否新注入，不能据此推断模型已读）。

**只读观察者与可改写钩子是分开的**：`observe.*` 拿到深拷贝，改它不影响实验，抛错只记 `observer_error`；能改变执行与数据的是 `beforeTool` / `afterTool` 两个可写钩子。`beforeTool` 名字在 `observe` 里也存在，但那是只读通知。

## 出口指标

每次 `run()` 返回的对象就是实验出口，字段如下：

| 字段 | 内容 |
|---|---|
| `status` | `done` / `max_rounds` / `llm_error` / `budget_exhausted` / `intervention_error` |
| `rounds` / `durationMs` / `llmCalls` | 轮次、耗时、模型调用次数 |
| `budget` | `{ limit, used, remaining }`；未设 `maxModelCalls` 时为 `null` |
| `answer` | 终局回答文本 |
| `toolStats` | **工具使用次数**：`[{ tool, calls, ok, fail, callFailed, inducedFaults, blocked, outcomes, avgMs, totalMs }]`，按次数降序 |
| `thinking` | **思维链**：`[{ round, source, text }]` |
| `outputs` | **模型输出**：`[{ round, content }]`（非空文字才记） |
| `decisions` | 工具选择序列：`[{ round, toolCalls:[{ tool, args }] }]` |
| `toolCalls` | 每次调用明细：`{ round, tool, ok, outcome, callOk, inducedFault, blocked, environment, elapsedMs, args, originalArgs, content, rawContent, intervened }`；`originalArgs` 仅在 beforeTool 改写时非空 |
| `intervenedCount` / `blockedCount` | 本次 run 中被 afterTool 改写的条数 / 被 beforeTool 拦截的条数 |
| `cost` | 本次 run 的费用：`{ promptTokens, completionTokens, cacheHitTokens, cacheMissTokens, cacheHitRate, cost, tier, currency }` |
| `usage` | `{ prompt, completion, total, cached }`（`cached` 是命中缓存的输入 token） |
| `traceFile` / `runId` | 该次运行的轨迹文件 |

`h.stats()` 是整场累计（不随单次 run 重置），`h.reset()` 才清零。

**思维链的来源如实标注，不合成也不脑补。**

`thinking` 目前只有一种来源：

| `source` | 何时出现 |
|---|---|
| `reasoning_content` | 模型真返回推理内容时。实测仅 `deepseek-reasoner` 有（它同时支持工具调用）；`deepseek-chat` 下该数组恒为空 |

非 reasoning 模型的行为从另外两个字段看：

| 字段 | 内容 |
|---|---|
| `outputs` | 模型写出来的文字：终局回答 + 带工具调用轮次里的说明文字 |
| `decisions` | 工具选择序列 `[{ round, toolCalls: [{ tool, args }] }]` |

所以 `deepseek-chat` 的「思维链」实际是 `decisions` + `outputs`；要真 CoT 就换 `DEEPSEEK_MODEL=deepseek-reasoner`。

CLI 侧同样有：每次 run 后打印出口摘要块，`--json` 直接吐结构化的 `lastRun`（适合脚本/cron），REPL 里 `/stats` 看累计。

### 结果语义（五个正交维度）

以前一个 `ok` 同时背「调用成功 / 注入故障 / 策略拦截 / 工具自报失败」几种锅，现在拆开：

| 字段 | 含义 | 谁能判定 |
|---|---|---|
| `callOk` | 这次调用有没有在 harness 层出错（传输异常、解析异常） | harness |
| `inducedFault` | 是否 `failRate` 主动注入的故障（不是工具坏了，是实验设的） | harness |
| `blocked` | 是否被 `beforeTool` 策略拦下（根本没有执行） | harness |
| `content` | 工具自报的结果，不透明字符串 | 只有工具自己知道，harness 不解释 |
| `environment` | 环境是否真的改变 | **永远 `null`：harness 不可知** |

`outcome` 是上述维度的聚合枚举：`ok` / `induced_fault` / `blocked_by_policy` / `call_error` / `invalid_arguments` / `unknown_tool` / `tool_reported_failure`。

注意 `ok` 仍保留以兼容旧读数，但**新的分析应看 `outcome` 与 `toolStats.outcomes`**：把注入故障或策略拦截算成「工具不可靠」是会被实验设计误导的。

### 术语约定

| 叫法 | 指什么 | 不指什么 |
|---|---|---|
| **可观测行为** | `decisions`（选了哪些工具、什么参数）+ `outputs`（写出来的文字） | 不是模型的完整内部推理 |
| **推理文本** | `thinking[].source = reasoning_content`，提供方返回什么就记什么 | 不保证完整、不保证忠实，`deepseek-chat` 下为空 |
| **工具自报结果** | 工具返回的字符串 | 不代表环境真的变了，也不代表调用成功 |

所以「模型是不是质疑了传感器」这类判断**不在这四类里** —— 它需要外部标注，harness 不做。

### session / run / round / reset

| 概念 | 边界 | 影响什么 |
|---|---|---|
| **session** | 一次 `createHarness()` 的生命周期 | 持有消息历史、`Metrics` 累计、模型调用预算计数、由预算派生的 `halted` 状态、轨迹文件 |
| **run** | 一次 `run(task)` 调用 | 追加 1 条 user 消息 + 1..`maxRounds` 轮；返回的指标是**计数快照差**（本次 run 的增量） |
| **round** | 一次模型调用及其后续工具执行 | 决定 `response` 数组的轮换下标（旧语义）；`sequence` 用的是**调用次数**而非 round |
| **reset()** | 手动重置 | 清空消息（回到 system + 初始 messages）、清 `Metrics`、清零本地 `modelCalls`，共享预算保持不变；**保留**记忆库、知识库、`tools/` 与已写好的轨迹文件 |
| **close()** | 收尾 | 刷轨迹写盘；之后仍可继续 `run()`，只是需要再次 `close()` 才能确保落盘 |

## Token 与费用

每次 `run()` 的返回里有 `cost`（本次 run），整场累计用 `h.cost()`：

```js
const report = h.cost();          // 按每次 run 开始时的费率累计
console.log(report.totals);
// { calls, promptTokens, completionTokens, totalTokens,
//   cacheHitTokens, cacheMissTokens, cost, cacheHitRate }
console.log(report.models);       // 按模型拆开（不同模型单价不同）
```

默认金额随检查点和快照保存。跨时段时 `tier` 为 `mixed`，同一模型没有统一单价时 `rates` 为 `null`。显式传入 `tier`、`at`、`pricing` 或 `holidays` 会按指定条件重算全部用量，例如 `h.cost({ tier: 'offPeak' })`。旧快照缺少历史金额时，受影响的模型按查询时费率重算，报告的 `notes` 会注明。

内置单价来自 DeepSeek 官方「模型 & 价格」页（元 / 百万 tokens）：

| 模型 | 缓存命中 | 缓存未命中 | 输出 |
|---|---|---|---|
| `deepseek-flash`（含 `deepseek-chat` 等旧名） | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| `deepseek-v4-pro`（含 `deepseek-reasoner`） | 0.15 / 0.30 | 4.5 / 9.0 | 13.5 / 27.0 |

单元格是「空闲 / 高峰」。高峰 = 北京时间周一至周五 9:00–12:00、14:00–18:00，其余半价。

三个计费边界：

- **未知模型**按 flash 估并标 `assumedPricing: true`，不假装知道价格
- **法定节假日**按空闲计，但节假日表要自己传 `h.cost({ holidays: ['2026-10-01'] })`
- 金额是**按刊例价估算**，不含赠送余额、折扣、Search/Fetch 等按次计费项；`pricingSource` 会带上出处链接

覆盖单价：`createHarness({ pricing: { 'deepseek-flash': { peak: {...}, offPeak: {...} } } })` 或 `h.cost({ pricing })`。

## 目录

```
package.json          type=module / main=index.mjs / npm scripts
.env.example          环境变量模板（复制成 .env 填 key）
.gitignore            挡住 .env / logs / memory / workspace
README.md             本文档（人类）
AGENTS.md             agent 快速上手版（硬规则 / 落点 / 踩过的坑）
index.mjs             库入口：export createHarness / runOnce / 各模块
src/
  index.mjs          CLI 入口：单次任务 / REPL / --json，参数解析
  sdk.mjs            createHarness：一次装配，返回可编程对象
  agent.mjs          AgentSession：消息历史 + 多轮工具循环
  metrics.mjs        出口指标：工具次数 / 思维链 / 输出 / token
  llm.mjs            DeepSeek(OpenAI 兼容)客户端，transport 可注入
  prompt.mjs         system prompt 组装（召回记忆 + 知识库索引 + 工具纪律）
  memory.mjs         记忆库 memory/facts.jsonl：写 / 按关键字召回 / 列
  kb.mjs             知识库 kb/**.md：索引 / 行号检索 / 按行范围读
  trace.mjs          轨迹落盘 logs/<runId>.jsonl
  text.mjs           中文 bigram + 拉丁词分词与打分
  random.mjs         可播种随机源（mulberry32），供延迟/失败注入/假模型抽样
  cost.mjs           Token 与费用：官方单价、峰谷时段、命中率
  snapshot.mjs       快照 / 恢复 / 分叉：状态抓取、消息配对校验、轮次截断
  world.mjs          世界与虚拟时钟：状态 / 观察 / 动作分离，可随快照恢复
  tools/registry.mjs 工具注册表（内置 / 声明式黑盒 / 代码黑盒）
  tools/blackbox.mjs 黑盒执行器：sleep + 返回体解析
  tools/builtin.mjs  内置工具：记忆、知识库、tool_create
examples/
  library-usage.mjs  库接入示例（可直接改任务跑）
  temperature-ab.mjs A/B 温度对照（离线假模型 / --real 真实模型）
  batch-ab.mjs       批量 A/B：N 次配对样本 + 汇总 + trials/manifest
  greenhouse-world.mjs 虚拟时钟长期任务示例（种植逻辑写在脚本里）
  perennial-adapter.mjs Project-Perennial 适配器（五工具 + 宿主循环）
  fixtures/tools/    只读样例工具：get_temperature、inspect_plant
test/
  selftest.mjs       15 项端到端自测（假模型，不烧额度）
  ab-acceptance.mjs  7 项 A/B 验收（断言在 transport 收到请求时）
  batch-acceptance.mjs 6 项批量验收（可复现性 / 种子生效 / 汇总口径）
  outcome-acceptance.mjs 9 项结果语义验收（E 项）
  policy-acceptance.mjs 6 项策略钩子验收（beforeTool）
  snapshot-acceptance.mjs 6 项快照验收（恢复/分叉/配对校验）
  http-acceptance.mjs 7 项真连验收（本地 node:http 上游）
  world-acceptance.mjs 6 项世界与虚拟时钟验收
  memory-acceptance.mjs 6 项记忆模式与观察者验收
  tool-create-reload.mjs 5 项运行期注册复加载验收（含子进程重启）
  tool-context-acceptance.mjs 5 项工具上下文验收（#3 实例状态 / #4 __outcome / #8 加载失败可见）
  …（其余见 docs/ACCEPTANCE.md）
scripts/
  check-docs.mjs       发版前文档一致性全检（npm run check:docs）
tools/               自定义工具放这里（*.json 声明式 / *.mjs 代码）
kb/                  知识库（递归扫描，子目录也吃）
memory/              运行时生成：facts.jsonl
logs/                运行时生成：每次运行的轨迹
workspace/           预留目录，当前无内置工具使用
```

## 两层「多轮」

1. **单次任务内的 LLM ↔ 工具循环**：模型一轮可以发起多个工具调用，harness 执行后回灌，直到模型给出终局回答或到达 `MAX_ROUNDS`。
2. **跨用户输入的历史**：`--repl` 模式下 `messages` 一直保留，所以「刚才那个订单」这类指代能接上；`/reset` 清空对话但保留记忆库。

## 黑盒工具：声明式（推荐）

在 `tools/` 下放一个 `*.json`，返回体想怎么改就怎么改，不用碰代码：

```json
{
  "name": "order_query",
  "description": "按订单号查询订单状态、承运商与运单号。",
  "parameters": {
    "type": "object",
    "properties": { "orderId": { "type": "string" } },
    "required": ["orderId"]
  },
  "latencyMs": [300, 900],
  "response": { "code": 0, "data": { "orderId": "{{orderId}}", "status": "SHIPPED" } }
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `name` | 工具名，`^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$`；省略则取文件名 |
| `description` | 面向模型的能力描述，写得像真实工具即可 |
| `parameters` | 输入 JSON Schema |
| `latencyMs` | 模拟耗时：数字或 `[最小, 最大]` 毫秒。默认 0 |
| `response` | 返回体：任意 JSON。**数组**则按 **round** 轮换（旧语义，保持不变）；`{"file":"fixtures/x.json"}` 则从文件读 |
| `sequence` | 按**调用次数**轮换的返回体数组（每条工具有独立计数器），条目支持 `{{参数}}` 插值 |
| `onExhausted` | `sequence` 用尽后的策略：`repeat-last`（默认）/ `cycle` / `error`（转成 `call_error`） |
| `literalResponse` | 原样返回，**不轮换也不插值** —— 用它表达「普通数组就是数据」 |
| `responseFile` | 从 JSON 文件读返回体（等价于 `response: {file}`，更直白） |
| `failRate` | `0..1`，按概率返回失败体（默认 0，不注入）。命中的结果会标 `inducedFault: true` |
| `failBody` | 失败时的返回体，默认 `{"error":"UPSTREAM_FAULT",...}` |
| `http` | 给了 `url` 就真发请求（`method`/`headers`/`timeoutMs` 可选）；不给就走 `response` |

`response` 里的 `{{参数名}}` 会被替换成实际入参（支持 `{{a.b}}` 取嵌套字段）。

## 黑盒工具：代码版

`tools/*.mjs` 导出 `meta` 与默认函数即可，函数内部随便做什么，harness 不窥探：

```js
export const meta = {
  name: 'weather_lookup',
  description: '查询指定城市的当前天气。',
  parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  latencyMs: [200, 500],
};

export default async ({ city }, ctx) => ({ city, temp: 9, condition: '多云' });
```

第二个参数 `ctx` 上有什么（都是**每实例**提供的，别用 `globalThis`）：

| 字段 | 说明 |
|---|---|
| `ctx.state` | 本 harness 实例独有的可变对象，跨调用保持、跨实例隔离（issue #3） |
| `ctx.world` | 该实例的 world（虚拟时钟 / 观察 / 动作），两个 harness 互不影响 |
| `ctx.rng` | 该实例的种子随机源（`next` / `int` / `chance` / `pick`） |
| `ctx.round` | 当前轮次 |
| `ctx.observers` | 只读观察者表（内置工具用得到，一般工具不需要碰） |

**`ok` 的语义**（issue #4）：模块工具的 `ok` **只表示调用是否正常完成**，恒为 `true`；抛错才是 `callOk: false`。

业务失败请在返回体里声明 `__outcome`，registry 会把它提取成 `outcome` 并从回灌内容里剥掉：

```js
export default async () => ({ __outcome: 'INPUT_CONFLICT', error: 'INPUT_CONFLICT', detail: '用户正在输入' });
// → 模型看到 {"error":"INPUT_CONFLICT","detail":"用户正在输入"}
// → 指标里 outcome='INPUT_CONFLICT'、ok=false、callOk=true
```

## 运行期自定义工具

模型可以自己调用 `tool_create` 注册新黑盒工具（给出 name / description / parameters / response / latencyMs），
harness 会把它写进 `tools/<name>.json` 并立即生效，下一轮就能调 —— 适合做「agent 自己造工具」这类实验。

## 内置工具（真实功能，不是黑盒）

| 工具 | 作用 |
|---|---|
| `memory_write` / `memory_search` / `memory_list` | 记忆库写入 / 关键字召回 / 列出最近条目 |
| `kb_list` / `kb_search` / `kb_read` | 知识库清单 / 带行号检索 / 按行范围读取 |
| `tool_create` | 运行期注册黑盒工具 |

记忆在每次 `run` 开始时按当前输入自动召回 top-K（`MEMORY_TOP_K`）注入 system prompt，所以刚写的事实下一轮就能看到。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `DEEPSEEK_API_KEY` | — | 必填（除自测外） |
| `DEEPSEEK_BASE_URL` | `https://api.deepseek.com` | 兼容其他 OpenAI 风格端点 |
| `DEEPSEEK_MODEL` | `deepseek-chat` | 需要支持 tool calling |
| `MAX_ROUNDS` | `8` | 单次任务工具轮数上限 |
| `MAX_MODEL_CALLS` | 不限 | 整场实验的模型调用总预算（也可 `--max-model-calls N`） |
| `MEMORY_TOP_K` | `5` | 每次 run 开始时自动召回的记忆条数（轮内不重算） |
| `TEMPERATURE` | `0.3` | 采样温度 |
| `REQUEST_TIMEOUT_MS` | `120000` | 单次模型请求超时 |

## 轨迹格式

`logs/run-<时间戳>-<随机串>.jsonl`，一行一个事件，每条都自动带 `runId`，`type` 取值：

`run_start` / `request` / `assistant` / `tool_result` / `tool_blocked` / `tool_rewritten` / `tool_deferred` / `tool_deferred_decided` / `memory_recall` / `context` / `llm_error` / `intervention_error` / `observer_error` / `budget_exhausted` / `max_rounds` / `run_end` / `tool_load_error`

| 事件 | 关键字段 |
|---|---|
| `run_start` | `model` / `temperature` / `seed` / `virtual_now` / `real_started_at` / `maxRounds` / `maxModelCalls` / `tools` / `memory_mode` / `memory_injection` / `before_tool` / `after_tool` / `log_requests` |
| `memory_recall` | `query` / `mode` / `injection` / `injected`（本轮是否新注入）/ `target`（本轮实际注入位置 `system` / `user-prefix` / `none`）/ `hits`（含 `score`） |
| `context` | `round` / `messages`（条数）/ `chars`（字符数）/ `virtual_now`，每次模型调用前记一条 |
| `observer_error` | `kind` / `message`：观察者抛错，不影响实验 |
| `request` | `messages`（实际发出的完整消息）/ `tools`（工具声明）/ `model` / `temperature`；仅在 `logRequests: true` 时出现，**不含 key 与鉴权头** |
| `tool_result` | `round` / `tool` / `tool_call_id` / `args`（有效入参）/ `original_args`（被 rewrite 时的模型原始入参）/ `ok` / `call_ok` / `induced_fault` / `blocked` / `outcome` / `environment` / `elapsed_ms` / `content`（回灌内容）/ `raw_content`（原始返回）/ `intervened` |
| `tool_blocked` | `round` / `tool` / `tool_call_id` / `args` / `reason` |
| `tool_rewritten` | `round` / `tool` / `tool_call_id` / `original_args` / `args` / `reason` |
| `intervention_error` | `tool` / `tool_call_id` / `phase`（`before` / `after`）/ `message`（回调的异常） |
| `budget_exhausted` | `limit` / `used` / `round` |

想查「这次是不是假成功」看 `ok`；想查「模型到底看到了什么」看 `content` 与 `request.messages`；想区分原始真值与干预后的值看 `raw_content`。

## 设计边界（有意为之）

- **不做异常判定**：harness 不知道工具返回 200 还是 500，只有 `ok` 这个提示性字段和原始字符串。要看真假，看日志。
- **不提供 shell 工具**：避免把实验 harness 变成无约束执行器。需要就自己写一个 `tools/*.mjs`，风险自理。
- **记忆是关键字检索**：没有 embedding，召回质量靠标签和用词；好处是完全确定性、可复现。
- **模型层失败才终止本轮**：网络 / HTTP / 鉴权失败时循环无处可走，直接返回错误；工具层失败永远不终止。

## 自测覆盖

19 套 / 145 项，**全部离线、不需要 API key**。逐套清单、判据与惯例见 [docs/ACCEPTANCE.md](./docs/ACCEPTANCE.md)。

发版前另跑 `npm run check:docs`（不在 `npm test` 里，因为要重跑全部套件数项数，约 2 分钟）：核对版本与 tag、规模数字、轨迹事件数量、目录树、示例索引、相对链接、「已知限制」里可机检的断言。

元验收由 `test/meta-acceptance.mjs` 执行，覆盖离线约束、付费示例开关、套件清单、版本与验收数量。

跑全部：`npm test`。

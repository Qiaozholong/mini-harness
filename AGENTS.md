# AGENTS.md

给「要在这个仓库里干活的 agent」看的快速上手版。人类请读 [README.md](./README.md)。

**先记住三件事，其余都是细节：**

1. 这是**实验用** harness，不是生产框架。它故意「看得少」：工具对它是黑盒，返回体不解析、不校验，异常不重试。
2. **改代码前先跑 `npm test`**（19 套、129 项，全部离线、不需要 key）。改完再跑一遍，绿了才算完。
3. **不要替模型判断数据真假**。所有「这次是假成功吗」「工具真的坏了吗」的判断留给人看轨迹 —— 这是本项目的核心设计边界，别越线。

---

## 1. 30 秒地图

```
index.mjs            库入口（export createHarness / runOnce / 各模块）
src/index.mjs        CLI 入口：单次任务 / REPL / --json
src/sdk.mjs          createHarness：装配一切，返回可编程对象
src/agent.mjs        AgentSession：消息历史 + 多轮工具循环（核心，改这里最危险）
src/tools/registry.mjs  工具注册表：内置 / 声明式黑盒 / 代码黑盒 + 白名单 + 每实例状态
src/tools/blackbox.mjs  黑盒执行器：sleep + 返回体解析（含 http 真连分支）
src/tools/builtin.mjs   内置工具：记忆 / 知识库 / tool_create
src/memory.mjs       记忆：facts.jsonl + 关键字召回
src/kb.mjs           知识库：索引 / 行号检索 / 按行读
src/metrics.mjs      出口指标：工具次数 / token / 思维链 / 输出
src/snapshot.mjs     快照 / 恢复 / 分叉 + 消息配对校验
src/world.mjs        世界与虚拟时钟（长期任务）
src/prompt.mjs       system prompt 组装（按能力出段落）
src/random.mjs       可播种随机源（延迟 / 失败注入 / 假模型抽样）
src/llm.mjs          DeepSeek(OpenAI 兼容) 客户端，transport 可注入
src/trace.mjs        轨迹落盘 logs/<runId>.jsonl（排队异步写，读文件前先 flush）
```

`tools/`（实验用工具）、`kb/`（知识库）、`examples/`（示例脚本）、`test/`（验收）是数据与脚本，不是框架代码。

## 2. 最短的验证回路

```bash
node test/selftest.mjs        # 15 项：循环 / 记忆 / 知识库 / 轨迹 / 指标 / SDK
npm test                      # 全部 19 套 129 项（离线，无 key）
node examples/temperature-ab.mjs        # 看一次 A/B 干预长什么样
node examples/greenhouse-world.mjs      # 看虚拟时钟长期任务
npm run check:docs                      # 发版前核对文档一致性（不在 npm test 里，约 2 分钟）
```

**永远不会**在测试里调真实模型：所有验收都用注入的假 transport。只有 `--real` 的示例脚本会花钱，且必须显式传参。

## 3. 改代码的硬规则

| 规则 | 为什么 |
|---|---|
| 工具结果一律当**不透明字符串**处理，不 parse、不校验、不改写语义 | 这是「黑盒」的定义；一旦解析，实验就在测 harness 而不是测模型 |
| 新增失败/异常分类时，**不要挤进同一个字段** | `ok` 曾经同时背「调用成功/注入故障/策略拦截」三件事，已被 E 项拆成 `callOk` / `inducedFault` / `blocked` / `content` / `environment` |
| `environment` 恒为 `null` | harness 不知道外部世界是否真的改变了，别假装知道 |
| 写轨迹的事件要带 `runId`（自动）与 `tool_call_id` | 事后要能把「模型看到什么」和「实际上发生了什么」对上 |
| 读轨迹文件前先 `await trace.flush()` | trace 是排队异步写，直接读是竞态（踩过两次） |
| 恢复/分叉消息前必过 `validateMessages` | 手工编辑历史最容易破坏 `tool_calls` 与 `tool` 结果的配对 |
| `tools/*.mjs` 的模块状态用 `ctx.state`，别用 `globalThis` | 模块顶层变量跨实例共享，两个 harness 会串 |
| 示例脚本用 `os.tmpdir()`，不写仓库目录 | 仓库的 `memory/` `logs/` 不能被动到（验收会检查） |

## 4. 加东西时的落点

| 你想加 | 加在哪 | 记得补 |
|---|---|---|
| 新工具（模拟 / 黑盒） | `tools/*.json`（声明式，优先）或 `tools/*.mjs`（要真逻辑时） | README 的工具章节不需要改，除非引入新字段 |
| 新钩子 | `createHarness` 选项 + `AgentSession` 构造参数 | 只读观察者放 `observe.*`；能改执行/数据的才单独开参数 |
| 新轨迹事件 | `trace.event(type, {...})` | README「轨迹格式」表 + 事件类型计数 |
| 新出口指标 | `Metrics.recordX` + `dump()/load()` + `diffCounts` | 三处都要同步，否则单次 run 与累计会对不上 |
| 新验收 | `test/*-acceptance.mjs` | `package.json` 的 `test` 链 + README「自测覆盖」+ 规模数字 |

## 5. 提交与分支（当前约定）

- **`main` 受仓库规则保护：任何推送都必须走 PR**（直推会被 `GH013` 拒绝，一行文档也一样）
- `main` 永远可跑：合并前 `npm test` 必须全绿
- 短分支：`feat/…` `fix/…` `docs/…` `test/…`；PR 正文写 `Closes #N`
- squash 合并，合并后删远程分支
- 版本号在 `package.json`，每个版本打一个 `vX.Y.Z` tag；**tag 必须指向 `main` 上的提交**
- 本地 `main` 与远程分叉时：`git fetch && git reset --hard origin/main`（自己的提交已在 PR 里）

## 6. 不要做的事

- ❌ 不要给 harness 加「自动判断工具结果真假」的能力（本项目的存在理由就是不这么做）
- ❌ 不要在测试里调真实 API；也不要把 key 写进任何文件（`.env` 已被 `.gitignore` 挡住）
- ❌ 不要为了让测试变绿而放宽断言 —— 先判断是实现错了还是断言错了，两者都要在提交信息里说明
- ❌ 不要在 `main` 上直推：仓库规则要求走 PR，直推会被 GitHub 拒绝（`GH013`）
- ❌ 不要把 `logs/`、`memory/`、`.env` 提交进仓库

## 7. 常见坑（都真踩过）

1. **中文列宽**：终端表格要按显示宽度补空格（CJK 算 2），`padEnd` 直接用会对不齐。
2. **PowerShell 发 JSON**：`Invoke-RestMethod` 无 charset 时按 Latin-1 发，中文会变 `?`；用 node 的 fetch 或显式 UTF-8 字节。
3. **假模型按会话记忆**：多轮历史会让「第 N 次唤醒」的假模型以为已经做过了，剧本要只看最后一条 `user` 之后的消息。
4. **白名单 + 缺工具文件**：恢复快照到新 root 时，工具文件必须先在位，否则构造期就会报「未注册」。
5. **`response` 数组按 round 轮换，`sequence` 按调用次数轮换**：两者语义不同，别混用。
6. **金额要按官方单价算**：`src/cost.mjs` 里是 2026 版刊例价，改价后先更新价表与 `cost-acceptance` 的快照断言，别让金额悄悄算错。
7. **共享单例别做 cache-busting**：宿主 import 工具侧的 helper 时不要加 `?t=`，否则拿到另一个模块实例，工具懒创建第二份状态（Perennial 适配器踩过）。
8. **模块工具 `ok` 恒为调用是否成功**：业务失败请在返回体里写 `__outcome`，别指望 `ok` 跟随返回体。

## 8. 需要真实模型时

```bash
cp .env.example .env          # 填 DEEPSEEK_API_KEY；不填也能跑全部离线验收
node --env-file=.env examples/batch-ab.mjs --real --runs 5
```

会花钱的只有 `--real`。跑之前先看该脚本注释里写的预估调用次数。

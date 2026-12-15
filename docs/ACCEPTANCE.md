# 验收清单

**所有套件都离线运行、不需要 API key。** 这条由 `test/meta-acceptance.mjs` 机检：任何测试文件里出现 `DEEPSEEK_API_KEY`、`--env-file`、`--real`，或没有注入假 `transport`，都会直接失败。

会花钱的只有 `examples/` 里显式带 `--real` 的脚本（见 README「示例索引」）。

| 套件 | 项数 | 需要 key | 覆盖什么 |
|---|---|---|---|
| `selftest.mjs` | 15 | 否 | 多轮循环收束 / 工具定义不泄漏实现 / 占位替换与真实延迟 / 记忆写读 / 知识库行号检索 / 坏参数不中断 / 轨迹完整 / 运行期注册 / 失败注入 / 未知工具 / 次数聚合 / 思维链与输出 / SDK 装配 / 跨 run 历史 / reset 语义 |
| `ab-acceptance.mjs` | 7 | 否 | 两组首次请求一致 / 干预只改回灌值且不泄漏原值 / 记忆与动态工具隔离（双向）/ 无干预＝原样、空串是有效替换 / 预算耗尽停止发请求 / 示例不联网不污染仓库 |
| `batch-acceptance.mjs` | 6 | 否 | `createRng` 可复现 / 黑盒延迟受种子控制 / 同 seed 两批逐字段一致 / 换 seed 变化 / 未触发干预样本单列 / 不指定 seed 时记录实际种子 |
| `outcome-acceptance.mjs` | 11 | 否 | 注入故障 vs 调用失败 / 未知工具单列 / `sequence` 按调用轮换 + `repeat-last` / `onExhausted` 的 `cycle`·`error` / `literalResponse` 原样 / 旧 `response` round 轮换不变 / `responseFile` / 配置冲突被拒 / 失败拆分统计 / `Metrics.counts()` 嵌套 `outcomes` 隔离与跨 run 统计 |
| `policy-acceptance.mjs` | 6 | 否 | veto 不产生副作用 / veto 后 `tool_call_id` 对得上 / rewrite 双 args 留存 / 钩子抛错走 `intervention_error` 且不产生 `tool_blocked` / `afterTool` 收到有效与原始 args / 同 seed 一致 |
| `snapshot-acceptance.mjs` | 6 | 否 | 恢复后消息与随机流续点一致 / 记忆迁移并写盘 / 工具计数器断点 / `fork(afterRound)` 截断合法 / 删掉工具结果被配对校验挡住 / 快照自带不可恢复清单 |
| `http-acceptance.mjs` | 7 | 否（本机起 `node:http`） | 200 JSON / URL 插值到线上 / args 作为 body / 500 归 `call_error` / 超时被捕获 / 端口不通被捕获 / 纯文本不误判 |
| `world-acceptance.mjs` | 6 | 否 | 工具共享同一 world / 观察与动作分开记 / 虚拟时间与真实耗时分开 / 轨迹带 `virtual_now` / 快照恢复世界状态与时钟 / 两个 harness 的 world 隔离 |
| `memory-acceptance.mjs` | 9 | 否 | auto 注入 system / manual 不注入但留工具 / off 连工具一起收起 / user-prefix 注入位置 / 观察者只读且抛错不中断 / `context` 记录消息数与字符数 / 显式·空串·messages 中 `system` 与自动模板·`none`·连续两轮的 `injected`·`target` 对照 |
| `tool-create-reload.mjs` | 5 | 否 | `tool_create` 落盘 / 新 harness 重新加载 / **子进程真重启**后仍可调用 / 重复注册 `NAME_TAKEN` / 重启后白名单精确生效 |
| `tool-context-acceptance.mjs` | 5 | 否 | `ctx.state` 同实例累积 / 跨实例隔离（对照 `globalThis`）/ `__outcome` 提取且剥离 / 白名单报错带原因 / `silent:false` 打印加载失败 |
| `system-append-acceptance.mjs` | 4 | 否 | append 追加在默认提示后 / 显式 system 与 append 拼接 / 不传时行为不变 / append 进快照可恢复 |
| `defer-acceptance.mjs` | 4 | 否 | defer+approve 真执行 / defer+reject 不执行且理由回灌 / 无 deferResolver 报错 / 解析器抛错走 `intervention_error` |
| `cost-acceptance.mjs` | 9 | 否 | 缓存命中率与未命中拆分 / 官方单价计费 / 峰谷翻倍 / 北京时间判定 / 多模型与未知兜底 / 汇总等于逐 run 相加 / 自定义价覆盖 / 价表快照 / 跨峰谷累计、重算与分叉 |
| `integration-gaps-acceptance.mjs` | 8 | 否 | compact 换历史且同轨迹继续 / compact 拒绝坏配对 / audit 写独立文件且不改 messages / 共享预算跨实例 / every 按序触发 / at 一次性自动注销 / cancel 与时长解析 / 定时回调抛错不中断 |
| `state-integrity-acceptance.mjs` | 19 | 否 | #30–#32 恢复后重置预算、旧快照白名单报错、末次请求耗尽额度； #22 记忆 off/manual/injection 随快照恢复 + 旧快照标 derived + 显式优先；#23 共享预算三处一致 + 耗尽后不再发请求；#21 检查点分叉不带后续轮次/跨 run 不泄漏/缺检查点报错/深拷贝隔离/max_rounds 也留点；捕获失败留空、实际 system 请求、预算恢复、模块状态往返 |
| `cli-assembly-acceptance.mjs` | 7 | 否 | CLI 不再自建组件 / SDK 暴露 CLI 所需访问器 / SDK 自带 world 且工具能拿到 / --help 不落轨迹 / 缺 key 退出码 1 且不留空轨迹 / 离线假 fetch 普通输出与 `--json` / REPL 与 SDK 契约 |
| `session-shape-acceptance.mjs` | 5 | 否 | 扁平形状仍可用且带 config·deps 视图 / 分组形状跑完一轮 / 分组 config 真的生效 / 回调与共享预算引用保留 / 缺依赖报错点名 |
| `meta-acceptance.mjs` | 6 | 否 | 测试不指向真实端点 / 用 createHarness·createLlm 必须注入假 transport / 文档套件表与实际文件一致 / 版本号三处一致 / README 数字与验收表一致 / 付费示例缺少授权时退出 |

合计 **145 项**。跑全部：`npm test`。

## 惯例

- 新增套件要同时更新本表与 README 的「自测项」数字（`meta-acceptance` 会检查本表与 `test/` 文件数是否一致）。
- 断言失败时先判断是**实现错了**还是**断言错了**；放宽断言必须在提交信息里说明理由。

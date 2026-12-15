import { AgentSession } from './agent.mjs';
import { loadConfig } from './config.mjs';
import { KnowledgeBase } from './kb.mjs';
import { createLlm } from './llm.mjs';
import { MemoryStore } from './memory.mjs';
import { Metrics } from './metrics.mjs';
import { summarizeCost } from './cost.mjs';
import { createRng } from './random.mjs';
import {
  NOT_RESTORABLE,
  SNAPSHOT_KIND,
  SNAPSHOT_VERSION,
  captureSnapshot,
  validateMessages,
} from './snapshot.mjs';
import { Trace, newRunId } from './trace.mjs';
import { ToolRegistry } from './tools/registry.mjs';
import { createWorld } from './world.mjs';

/**
 * 统一入口：一次调用装配整个 harness，返回可直接编程的对象。
 *
 * 实验相关选项（都可省略，省略即保持旧行为）：
 *   system             显式 system 文本；'' 表示明确的空系统提示
 *   messages           初始消息（不含 system），内部深拷贝
 *   tools              工具白名单（名字数组）；[] 表示明确不给工具
 *   disableBuiltins    true 时不加载内置工具（记忆/知识库/tool_create）
 *   disableMemoryRecall true 时不做自动记忆召回
 *   disableKbIndex     true 时 system prompt 不含知识库索引
 *   maxModelCalls      整场实验共享的模型调用预算
 *   afterTool          工具返回干预点 ({ tool, args, callId, round, raw }) => string | undefined
 *   logRequests        true 时把完整请求（messages + 工具声明 + 采样参数）写进轨迹
 *
 * ```js
 * import { createHarness } from '../index.mjs';
 * const h = await createHarness({ silent: true });
 * const r = await h.run('查一下订单 A1001');
 * console.log(r.toolStats, r.thinking, r.outputs);
 * await h.close();
 * ```
 */
export async function createHarness(options = {}) {
  const { root, apiKey, transport, silent = true, echo, runPrefix = 'exp', restore } = options;

  // 恢复快照时：快照里的配置作为默认值，显式传入的选项优先
  const restoreCfg = restore?.config ?? {};
  const restoring = Boolean(restore);
  const pick = (key, restored, fallback) =>
    options[key] !== undefined ? options[key] : restored === undefined || restored === null ? fallback : restored;

  const model = pick('model', restoreCfg.model, undefined);
  const maxRounds = pick('maxRounds', restoreCfg.maxRounds, undefined);
  const memoryTopK = pick('memoryTopK', restoreCfg.memoryTopK, undefined);
  const temperature = pick('temperature', restoreCfg.temperature, undefined);
  const maxModelCalls = pick('maxModelCalls', restoreCfg.maxModelCalls, undefined);
  const tools = pick('tools', restoreCfg.whitelist, null);
  const system = pick('system', restoreCfg.systemText, undefined);
  // system 追加段：避免整体替换丢失默认提示（issue #2）
  const systemAppend = pick('systemAppend', restoreCfg.systemAppend, null);
  const seed = pick('seed', restoreCfg.seed, undefined);
  const messages = options.messages;
  const disableBuiltins =
    options.disableBuiltins !== undefined ? options.disableBuiltins : Boolean(restoreCfg.disableBuiltins);
  const disableMemoryRecall =
    options.disableMemoryRecall ?? (options.memoryMode !== 'auto' && restoreCfg.autoRecall === false);
  const disableKbIndex =
    options.disableKbIndex !== undefined ? options.disableKbIndex : restoreCfg.kbIndexEnabled === false;
  const beforeTool = options.beforeTool ?? null;
  const afterTool = options.afterTool ?? null;
  const deferResolver = options.deferResolver ?? null;
  const pricing = options.pricing ?? null;
  // 跨实例共享预算：{ used, limit } 对象，多个 harness 共用一份计数
  // 快照保存的是额度与用量，不与原实例共享引用；显式指定预算时按新配置执行。
  const budget = options.budget ?? null;
  const restoreBudget = options.budget === undefined && options.maxModelCalls === undefined;
  const logRequests = options.logRequests === true;

  // ---- B：世界与虚拟时钟（每实例一份，工具通过 ctx.world 拿到同一个） ----
  const world = options.world ?? createWorld({ label: runPrefix });

  // ---- D：记忆模式、注入位置、只读观察者 ----
  // 恢复优先级：显式参数 > 快照记录 > 旧快照派生 > 默认。
  // 旧快照只存了 autoRecall，无法区分 manual 与 off，派生结果会标 memorySource='derived'。
  const explicitMode = ['auto', 'manual', 'off'].includes(options.memoryMode) ? options.memoryMode : null;
  const snapshotMode = ['auto', 'manual', 'off'].includes(restoreCfg.memoryMode) ? restoreCfg.memoryMode : null;
  // 无法区分旧版 manual / off 时，避免在恢复过程中重新授权记忆工具。
  const derivedMode = restoreCfg.autoRecall !== false ? 'auto' : restoreCfg.memoryToolsEnabled ? 'manual' : 'off';
  const memoryMode = explicitMode ?? snapshotMode ?? (restoring ? derivedMode : 'auto');
  const memorySource = explicitMode ? 'explicit' : snapshotMode ? 'snapshot' : restoring ? 'derived' : 'default';

  const explicitInjection = ['system', 'user-prefix', 'none'].includes(options.memoryInjection)
    ? options.memoryInjection
    : null;
  const snapshotInjection = ['system', 'user-prefix', 'none'].includes(restoreCfg.memoryInjection)
    ? restoreCfg.memoryInjection
    : null;
  const memoryInjection = explicitInjection ?? snapshotInjection ?? 'system';
  const injectionSource = explicitInjection ? 'explicit' : snapshotInjection ? 'snapshot' : restoring ? 'derived' : 'default';
  const observe = options.observe && typeof options.observe === 'object' ? options.observe : {};

  const cfg = loadConfig({ root, model, maxRounds, memoryTopK, temperature, maxModelCalls, apiKey });

  // 随机源：给了 seed 就可复现；没给则随机生成，但会记进轨迹与结果里
  const rng = createRng(seed);

  // transport 用于离线实验（假模型），给了就不需要 key
  const llm = createLlm({ ...cfg, transport });
  const trace = new Trace({
    dir: cfg.paths.logs,
    runId: newRunId(runPrefix),
    silent,
    echo: echo ?? console,
  });
  await trace.init();

  const memory = await new MemoryStore({ dir: cfg.paths.memory }).load();
  const kb = await new KnowledgeBase({ dir: cfg.paths.kb }).index();
  const registry = new ToolRegistry({
    cfg,
    memory,
    kb,
    trace,
    disableBuiltins,
    disableMemoryTools: memoryMode === 'off',
    whitelist: Array.isArray(tools) ? tools : null,
    rng,
    world,
  });
  await registry.load();

  // 加载失败要说出来，别只留在 loadErrors 里（issue #8）
  if (!silent && registry.loadErrors.length) {
    console.error(`[harness] ${registry.loadErrors.length} 个工具文件加载失败：`);
    for (const item of registry.loadErrors) {
      const file = String(item.file).split(/[\\/]/).pop();
      console.error(`  - ${file}: ${item.error}`);
    }
  }

  // 白名单写错名字要立刻报错，并说明「为什么没加载成功」
  if (Array.isArray(tools) && tools.length) {
    const unknown = registry.unknownWhitelistNames();
    if (unknown.length) {
      const details = unknown.map((name) => {
        if (registry.disabledMemoryTools.has(name)) {
          const reason = memorySource === 'derived' && restoreCfg.memoryToolsEnabled === undefined
            ? '旧快照无法判断记忆模式，已按 off 处理'
            : "memoryMode: 'off' 已禁用记忆工具";
          return `${name}（${reason}；要保留工具请显式传 memoryMode: 'manual'）`;
        }
        const failure = registry.loadErrors.find((item) => String(item.file).includes(name));
        return failure ? `${name}（加载失败：${failure.error}）` : `${name}（没有对应的工具文件）`;
      });
      throw new Error(
        `工具白名单里存在未注册的名字：${details.join('；')}（可用：${registry.allNames().join(', ') || '无'}）`,
      );
    }
  }

  const metrics = new Metrics();
  const checkpointLimit = options.checkpointLimit ?? 32;
  const session = new AgentSession({
    config: {
      silent, systemText: system, systemAppend,
      initialMessages: Array.isArray(messages) ? messages : [],
      autoRecall: !disableMemoryRecall,
      kbIndexEnabled: !disableKbIndex,
      maxModelCalls: cfg.maxModelCalls,
      logRequests, seed: rng.seed, memoryMode, memoryInjection, pricing, checkpointLimit,
    },
    deps: {
      cfg, llm, registry, memory, kb, trace, metrics, world, rng, budget,
      beforeTool, afterTool, deferResolver, observers: observe,
      captureState: () => captureSnapshot({ cfg, session, metrics, memory, registry, rng, world }),
    },
  });

  // ---- 从快照恢复 ----
  let restoreInfo = null;
  if (restore) {
    if (restore.kind !== SNAPSHOT_KIND) throw new Error(`不是 mini-harness 快照：kind=${restore.kind}`);
    if (Number(restore.version) > SNAPSHOT_VERSION) {
      throw new Error(`快照版本 ${restore.version} 高于本代码支持的 ${SNAPSHOT_VERSION}，请先升级 harness`);
    }

    // 消息编辑（导出→改→导入）最容易破坏调用/结果配对，恢复前强制校验
    const historySource = options.messages ?? restore.session?.messages ?? [];
    validateMessages(historySource);
    const history = structuredClone(historySource);
    // 使用构造器已经合成的首条消息，避免重复追加或覆盖非 system 的首条历史。
    if (history[0]?.role !== 'system') history.unshift(session.messages[0]);
    else if (options.system !== undefined || options.systemAppend !== undefined) history[0] = session.messages[0];
    session.messages = history;
    session.modelCalls = Number(restore.session?.modelCalls) || 0;
    if (restoreBudget && restore.session?.sharedBudget) {
      session.restoreBudget(restore.session.sharedBudget);
    }
    // 旧版可能只留下 halted，无法根据本地计数还原已耗尽的共享预算。
    if (restore.session?.halted && !session.halted && restoreBudget) {
      throw new Error('旧快照标记预算已耗尽，但缺少对应额度。请显式提供 budget 或 maxModelCalls。');
    }

    if (restore.rng) rng.setState(restore.rng);

    memory.replaceAll(restore.memory?.records ?? []);
    await memory.persist();

    if (restore.metrics) metrics.load(restore.metrics);
    if (restore.virtualTime) world.restore(restore.virtualTime);

    for (const [name, state] of Object.entries(restore.tools?.instanceState ?? {})) {
      registry.instanceState.set(name, structuredClone(state));
    }
    for (const [name, used] of Object.entries(restore.tools?.sequenceCounters ?? {})) {
      const spec = registry.blackboxes.get(name);
      if (spec) spec.__seq = Number(used) || 0;
    }

    restoreInfo = {
      from: restore.createdAt ?? null,
      forkedAfterRound: restore.forkedAfterRound ?? null,
      messages: session.messages.length,
      memory: memory.size,
      modelCalls: session.modelCalls,
      // 记忆模式与注入位置从哪来：explicit / snapshot / derived（旧快照无法区分时）
      memoryMode,
      memoryInjection,
      memoryModeSource: memorySource,
      memoryInjectionSource: injectionSource,
      notRestorable: restore.notRestorable ?? [...NOT_RESTORABLE],
    };
  }

  const harness = {
    cfg,
    llm,
    trace,
    memory,
    kb,
    registry,
    metrics,
    session,
    rng,
    seed: rng.seed,
    world,

    /** 跑一轮任务，返回结构化结果（含出口指标） */
    async run(task) {
      await session.run(task);
      return session.lastRun;
    },

    /** 清空对话历史、指标与预算计数，保留记忆库与知识库 */
    reset() {
      session.reset();
      metrics.reset();
    },

    /**
     * 原地替换对话历史（跨期压缩 / 交接）。
     * 与新建 harness 的区别：同一条轨迹、同一份指标、同一个预算计数器继续用。
     */
    compact(input) {
      return session.compact(input);
    },

    /** 审计通道：写 `audit/<runId>.jsonl`，永不进 messages（给人看，不给模型看） */
    async audit(kind, payload = {}) {
      return trace.audit(kind, payload);
    },

    /** 整场实验的累计指标（不是单次 run 的） */
    stats() {
      return metrics.snapshot();
    },

    /** 当前配置的只读副本（CLI 打印用；不要在外部改它） */
    config() {
      return {
        model: cfg.model,
        temperature: cfg.temperature,
        maxRounds: cfg.maxRounds,
        maxModelCalls: cfg.maxModelCalls,
        memoryTopK: cfg.memoryTopK,
        root,
        paths: { ...cfg.paths },
      };
    },

    // 下面四个是 SDK 装配出来的组件本体：CLI / 宿主直接复用，避免再装配一套（issue #25）。
    // 它们是内部对象，改之前先确认不会绕过钩子、预算与轨迹。
    registry,
    memory,
    kb,
    metrics,

    /**
     * Token 与费用报告（整场实验累计）。
     * @param {{at?: Date, tier?: 'peak'|'offPeak', pricing?: object, holidays?: string[]}} [options]
     */
    cost(options = {}) {
      const historical = [options.at, options.tier, options.pricing, options.holidays].every(value => value == null);
      return summarizeCost(
        metrics.usageByModel().map((entry) => ({
          model: entry.model,
          calls: entry.calls,
          recorded: historical ? entry : null,
          usage: { prompt: entry.prompt, completion: entry.completion, cached: entry.cached },
        })),
        { at: options.at ?? new Date(), tier: options.tier, pricing: options.pricing ?? pricing, holidays: options.holidays },
      );
    },

    /** 模型调用预算状态 */
    budget() {
      // 与执行判断、result.budget 同源（共享预算下尤其重要，issue #23）
      return session.budgetInfo();
    },

    /** 暴露给模型的工具定义（只有 name / description / parameters） */
    tools() {
      return registry.list().map((item) => item.function);
    },

    toolNames() {
      return registry.names();
    },

    /** 只读导出当前对话历史（深拷贝，改它不会影响实验） */
    history() {
      return structuredClone(session.messages);
    },

    memoryFacts(limit = 20) {
      return memory.list(limit);
    },

    async remember(text, tags = []) {
      return memory.add({ text, tags, source: 'sdk', runId: trace.runId });
    },

    kbFiles() {
      return kb.files.map((file) => ({ path: file.rel, title: file.title, lines: file.lines }));
    },

    /** 出口：把轨迹路径 + 累计指标 + 配置快照打成一份可落盘的记录 */
    export() {
      return {
        runId: trace.runId,
        traceFile: trace.file,
        model: llm.model,
        seed: rng.seed,
        temperature: cfg.temperature,
        maxRounds: cfg.maxRounds,
        budget: harness.budget(),
        historyLength: session.messages.length,
        stats: metrics.snapshot(),
        memory: memory.list(50),
        kb: harness.kbFiles(),
        tools: harness.toolNames(),
      };
    },

    /** 抓取可落盘的状态快照（不含外部世界与远端模型） */
    snapshot() {
      return captureSnapshot({ cfg, session, metrics, memory, registry, rng, world });
    },

    /**
     * 从第 afterRound 轮结束处分叉出一个快照（不会自动建新 harness）。
     * 承接方式：`createHarness({ root: 新目录, restore: 分叉快照, beforeTool/afterTool: 新钩子 })`
     */
    fork({ afterRound } = {}) {
      const round = Number(afterRound);
      const checkpoint = session.checkpointAt(round);
      if (!checkpoint) {
        const available = session.checkpointRounds();
        throw new Error(
          `没有第 ${round} 轮的检查点，无法分叉（不会退化成只截断消息）。` +
            `可用轮次：${available.length ? available.join(', ') : '（还没有检查点，先至少跑完一轮）'}`,
        );
      }
      const snapshot = structuredClone(checkpoint.snapshot);
      return {
        ...snapshot,
        session: { ...snapshot.session, messages: snapshot.session.messages },
        forkedAfterRound: round,
        forkedAt: checkpoint.at,
      };
    },

    /** 本实例是否来自快照（null 表示从零开始） */
    restored: restoreInfo,

    async close() {
      await trace.flush();
    },
  };

  return harness;
}

/** 一次性实验：建 harness → 跑一个任务 → 关闭，返回结果 */
export async function runOnce({ task, ...options } = {}) {
  const harness = await createHarness(options);
  try {
    return await harness.run(task);
  } finally {
    await harness.close();
  }
}

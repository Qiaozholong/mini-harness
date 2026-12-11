import { AgentSession } from './agent.mjs';
import { loadConfig } from './config.mjs';
import { KnowledgeBase } from './kb.mjs';
import { createLlm } from './llm.mjs';
import { MemoryStore } from './memory.mjs';
import { Metrics } from './metrics.mjs';
import { createRng } from './random.mjs';
import { Trace, newRunId } from './trace.mjs';
import { ToolRegistry } from './tools/registry.mjs';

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
  const {
    root,
    model,
    maxRounds,
    memoryTopK,
    temperature,
    maxModelCalls,
    apiKey,
    transport,
    silent = true,
    echo,
    runPrefix = 'exp',
    // 实验控制
    system,
    messages,
    tools,
    disableBuiltins = false,
    disableMemoryRecall = false,
    disableKbIndex = false,
    beforeTool = null,
    afterTool = null,
    logRequests = false,
    seed,
  } = options;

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
    whitelist: Array.isArray(tools) ? tools : null,
    rng,
  });
  await registry.load();

  // 白名单写错名字要立刻报错，而不是静默少一个工具
  if (Array.isArray(tools) && tools.length) {
    const unknown = registry.unknownWhitelistNames();
    if (unknown.length) {
      throw new Error(
        `工具白名单里存在未注册的名字：${unknown.join(', ')}（可用：${registry.allNames().join(', ') || '无'}）`,
      );
    }
  }

  const metrics = new Metrics();
  const session = new AgentSession({
    cfg,
    llm,
    registry,
    memory,
    kb,
    trace,
    metrics,
    silent,
    systemText: system,
    initialMessages: Array.isArray(messages) ? messages : [],
    autoRecall: !disableMemoryRecall,
    kbIndexEnabled: !disableKbIndex,
    maxModelCalls: cfg.maxModelCalls,
    beforeTool,
    afterTool,
    logRequests,
    seed: rng.seed,
  });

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

    /** 整场实验的累计指标（不是单次 run 的） */
    stats() {
      return metrics.snapshot();
    },

    /** 模型调用预算状态 */
    budget() {
      const limit = session.maxModelCalls;
      return {
        limit,
        used: session.modelCalls,
        remaining: limit === null ? null : Math.max(0, limit - session.modelCalls),
        halted: session.halted,
      };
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

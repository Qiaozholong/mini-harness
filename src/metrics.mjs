/**
 * 实验出口指标：工具使用次数、思维链、模型输出、token 用量。
 *
 * 设计取舍：
 * - 累计在 Metrics 上（整个 session 不重置），每次 run 用 diffCounts 取增量，
 *   这样既有本轮视角，也有整场实验的总账。
 * - 思维链分三个来源如实记录，不合成、不脑补：
 *     reasoning_content —— 模型真返回的推理内容（deepseek-reasoner 才有）
 *     content           —— 带工具调用的轮次里模型写的说明文字
 *     decision          —— 工具选择序列（没有任何自然语言时的最小可观测量）
 */
export class Metrics {
  constructor() {
    this.reset();
  }

  reset() {
    this.startedAt = Date.now();
    this.llmCalls = 0;
    this.usage = { prompt: 0, completion: 0, total: 0, cached: 0 };
    // 按模型分开累计：费用统计要用（不同模型单价不同）
    this.byModel = new Map();
    this.tools = new Map();
    this.thinking = [];
    this.outputs = [];
    this.decisions = [];
    this.toolCalls = [];
    this.lastFinishReason = null;
  }

  /** 导出全部计数与明细（快照用，纯 JSON） */
  dump() {
    return {
      llmCalls: this.llmCalls,
      usage: { ...this.usage },
      byModel: [...this.byModel.values()].map((entry) => ({ ...entry })),
      tools: [...this.tools.values()].map((entry) => ({ ...entry, outcomes: { ...entry.outcomes } })),
      thinking: structuredClone(this.thinking),
      outputs: structuredClone(this.outputs),
      decisions: structuredClone(this.decisions),
      toolCalls: structuredClone(this.toolCalls),
      lastFinishReason: this.lastFinishReason,
    };
  }

  /** 从快照恢复（覆盖式） */
  load(state = {}) {
    this.llmCalls = Number(state.llmCalls) || 0;
    this.usage = { prompt: 0, completion: 0, total: 0, cached: 0, ...(state.usage ?? {}) };
    this.byModel = new Map((state.byModel ?? []).map((entry) => [entry.model, { ...entry }]));
    this.tools = new Map(
      (state.tools ?? []).map((entry) => [entry.tool, { ...entry, outcomes: { ...(entry.outcomes ?? {}) } }]),
    );
    this.thinking = [...(state.thinking ?? [])];
    this.outputs = [...(state.outputs ?? [])];
    this.decisions = [...(state.decisions ?? [])];
    this.toolCalls = [...(state.toolCalls ?? [])];
    this.lastFinishReason = state.lastFinishReason ?? null;
    this.startedAt = Date.now();
    return this;
  }

  recordLlm({ round, usage, finishReason, model = 'unknown', bill }) {
    this.llmCalls += 1;
    if (usage) {
      this.usage.prompt += Number(usage.prompt_tokens) || 0;
      this.usage.completion += Number(usage.completion_tokens) || 0;
      this.usage.total += Number(usage.total_tokens) || 0;
      this.usage.cached += Number(usage.prompt_cache_hit_tokens) || 0;
    }

    // 按模型累计（费用统计按模型单价算）
    const perModel = this.byModel.get(model) ?? { model, calls: 0, prompt: 0, completion: 0, total: 0, cached: 0 };
    // 每轮都入账，保证中途 fork 也能恢复当时的金额。旧快照缺价格时不伪造历史。
    const billing = bill?.(this.usage);
    if (billing && (!perModel.calls || perModel.billedMicros != null)) {
      perModel.billedMicros = (perModel.billedMicros ?? 0) + billing.micros;
      perModel.billedTier = !perModel.billedTier || perModel.billedTier === billing.tier ? billing.tier : 'mixed';
      const rates = JSON.stringify(billing.rates);
      perModel.billedRates = !perModel.calls || perModel.billedRates === rates ? rates : null;
      perModel.assumedPricing ||= billing.assumedPricing;
    } else {
      delete perModel.billedMicros;
    }
    perModel.calls += 1;
    perModel.prompt += Number(usage?.prompt_tokens) || 0;
    perModel.completion += Number(usage?.completion_tokens) || 0;
    perModel.total += Number(usage?.total_tokens) || (Number(usage?.prompt_tokens) || 0) + (Number(usage?.completion_tokens) || 0);
    perModel.cached += Number(usage?.prompt_cache_hit_tokens) || 0;
    this.byModel.set(model, perModel);

    this.lastFinishReason = finishReason ?? null;
    return round;
  }

  /** 按模型拆分的用量（费用统计的输入） */
  usageByModel() {
    return [...this.byModel.values()].sort((a, b) => b.total - a.total);
  }

  recordThinking({ round, text, source = 'reasoning_content' }) {
    const value = String(text ?? '').trim();
    if (!value) return;
    this.thinking.push({ round, source, text: value });
  }

  recordOutput({ round, content }) {
    const value = String(content ?? '').trim();
    if (!value) return;
    this.outputs.push({ round, content: value });
  }

  recordDecision({ round, toolCalls }) {
    if (!toolCalls?.length) return;
    this.decisions.push({
      round,
      toolCalls: toolCalls.map((call) => ({ tool: call.function?.name ?? '', args: call.function?.arguments ?? '' })),
    });
  }

  recordTool({
    round,
    tool,
    ok,
    elapsedMs,
    args = null,
    originalArgs = null,
    content = null,
    rawContent = null,
    intervened = false,
    outcome = null,
    callOk = null,
    inducedFault = false,
    blocked = false,
    deferred = false,
  }) {
    const entry = this.tools.get(tool) ?? {
      tool,
      calls: 0,
      ok: 0,
      fail: 0,
      callFailed: 0,
      inducedFaults: 0,
      blocked: 0,
      outcomes: {},
      totalMs: 0,
      minMs: Number.POSITIVE_INFINITY,
      maxMs: 0,
    };
    entry.calls += 1;
    if (ok) entry.ok += 1;
    else entry.fail += 1;
    if (callOk === false) entry.callFailed += 1;
    if (inducedFault) entry.inducedFaults += 1;
    if (blocked) entry.blocked += 1;
    if (outcome) entry.outcomes[outcome] = (entry.outcomes[outcome] ?? 0) + 1;
    entry.totalMs += Number(elapsedMs) || 0;
    entry.minMs = Math.min(entry.minMs, Number(elapsedMs) || 0);
    entry.maxMs = Math.max(entry.maxMs, Number(elapsedMs) || 0);
    this.tools.set(tool, entry);

    this.toolCalls.push({
      round,
      tool,
      ok: Boolean(ok),
      outcome,
      callOk,
      inducedFault: Boolean(inducedFault),
      blocked: Boolean(blocked),
      deferred: Boolean(deferred),
      environment: null,
      elapsedMs: Number(elapsedMs) || 0,
      args,
      // 被 beforeTool 改写时保留模型原始入参
      originalArgs: originalArgs ?? null,
      // content = 实际回灌给模型的内容；rawContent = 工具原始返回（干预前）
      content,
      rawContent: rawContent === null || rawContent === undefined ? content : rawContent,
      intervened: Boolean(intervened),
    });
  }

  toolStats() {
    return [...this.tools.values()]
      .map((entry) => ({
        tool: entry.tool,
        calls: entry.calls,
        ok: entry.ok,
        fail: entry.fail,
        callFailed: entry.callFailed,
        inducedFaults: entry.inducedFaults,
        blocked: entry.blocked,
        outcomes: { ...entry.outcomes },
        avgMs: entry.calls ? Math.round(entry.totalMs / entry.calls) : 0,
        minMs: Number.isFinite(entry.minMs) ? entry.minMs : 0,
        maxMs: entry.maxMs,
      }))
      .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  }

  /** 取当前计数快照，用于算某一次 run 的增量 */
  counts() {
    return {
      llmCalls: this.llmCalls,
      usage: { ...this.usage },
      tools: new Map([...this.tools].map(([name, entry]) => [name, { ...entry, outcomes: { ...entry.outcomes } }])),
    };
  }

  snapshot() {
    return {
      llmCalls: this.llmCalls,
      usage: { ...this.usage },
      toolCallCount: this.toolCalls.length,
      toolStats: this.toolStats(),
      thinkingCount: this.thinking.length,
      outputCount: this.outputs.length,
      thinking: this.thinking,
      outputs: this.outputs,
      decisions: this.decisions,
      elapsedMs: Date.now() - this.startedAt,
    };
  }

  /** 终端友好的一行一工具表格 */
  formatToolTable() {
    const stats = this.toolStats();
    if (!stats.length) return '（本次没有工具调用）';
    return stats
      .map(
        (entry) =>
          `  ${entry.tool.padEnd(20)} ${String(entry.calls).padStart(2)} 次   ok ${String(entry.ok).padStart(2)} / fail ${String(
            entry.fail,
          ).padStart(2)}   平均 ${String(entry.avgMs).padStart(5)}ms  ${entry.minMs}~${entry.maxMs}ms`,
      )
      .join('\n');
  }
}

export function diffUsage(before, after) {
  return {
    prompt: after.prompt - before.prompt,
    completion: after.completion - before.completion,
    total: after.total - before.total,
    cached: after.cached - before.cached,
  };
}

/** 计算两次计数快照之间的增量（即单次 run 的账） */
export function diffCounts(before, after) {
  const toolStats = [];
  for (const [tool, entry] of after.tools) {
    const prev = before.tools.get(tool);
    const calls = entry.calls - (prev?.calls ?? 0);
    if (calls <= 0) continue;
    const totalMs = entry.totalMs - (prev?.totalMs ?? 0);
    const outcomes = {};
    for (const [key, value] of Object.entries(entry.outcomes ?? {})) {
      const delta = value - (prev?.outcomes?.[key] ?? 0);
      if (delta > 0) outcomes[key] = delta;
    }
    toolStats.push({
      tool,
      calls,
      ok: entry.ok - (prev?.ok ?? 0),
      fail: entry.fail - (prev?.fail ?? 0),
      callFailed: entry.callFailed - (prev?.callFailed ?? 0),
      inducedFaults: entry.inducedFaults - (prev?.inducedFaults ?? 0),
      blocked: entry.blocked - (prev?.blocked ?? 0),
      outcomes,
      avgMs: Math.round(totalMs / calls),
      totalMs,
    });
  }
  toolStats.sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));

  return {
    llmCalls: after.llmCalls - before.llmCalls,
    usage: diffUsage(before.usage, after.usage),
    toolStats,
  };
}

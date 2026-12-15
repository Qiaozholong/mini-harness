import { Metrics, diffCounts, diffUsage } from './metrics.mjs';
import { computeUsageCost } from './cost.mjs';
import { validateMessages } from './snapshot.mjs';
import { buildSystemPrompt } from './prompt.mjs';
import { preview } from './text.mjs';

const clone = (value) => (value === undefined ? value : structuredClone(value));

function normalizeAssistantMessage(message = {}) {
  const out = { role: 'assistant', content: message.content ?? '' };
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];

  if (calls.length) {
    out.tool_calls = calls.map((call, index) => {
      const rawArguments = call.function?.arguments;
      return {
        id: call.id ?? `call_${index}`,
        type: 'function',
        function: {
          name: call.function?.name ?? '',
          arguments:
            typeof rawArguments === 'string' ? rawArguments : JSON.stringify(rawArguments ?? {}),
        },
      };
    });
  }

  // reasoning_content 不进 messages（回传给 API 会报错），只写进 metrics / trace
  return out;
}

/**
 * 多轮 agent 循环。
 * 两层「多轮」：
 *   1. 单次 run 内 LLM <-> 工具的轮次循环（上限 cfg.maxRounds）
 *   2. 跨用户输入的消息历史（REPL 里一直保留，直到 reset）
 *
 * 异常策略：工具层怎么炸都不中断循环，结果原样回灌给模型；
 * 只有模型层（网络/HTTP/鉴权）失败才终止本轮。
 * 干预回调（afterTool）抛错则视为实验脚本故障：终止本轮并标记 intervention_error，
 * 不伪装成工具故障。
 */
export class AgentSession {
  /**
   * 两种构造形状都支持（issue #24）：
   *
   *   // A. 扁平（既有写法，SDK 与外部调用方还在用）
   *   new AgentSession({ cfg, llm, registry, memory, kb, trace, metrics, ... })
   *
   *   // B. 分组（推荐）：可保存的实验配置 vs 运行时依赖分开
   *   new AgentSession({
   *     config: { maxModelCalls, memoryMode, systemAppend, ... },
   *     deps:   { cfg, llm, registry, memory, kb, trace, metrics, world, rng, ... },
   *   })
   *
   * 分组的用处：`config` 里都是可序列化、可进快照的实验条件；
   * `deps` 里是组件实例、回调与共享引用（budgetRef），不该被序列化。
   */
  constructor(input = {}) {
    const { config: configGroup = {}, deps: depsGroup = {}, ...flatInput } = input ?? {};
    const {
      cfg,
      llm,
      registry,
      memory,
      kb,
      trace,
      metrics,
      silent = false,
      systemText,
      initialMessages = [],
      autoRecall = true,
      kbIndexEnabled = true,
      maxModelCalls = null,
      budget = null,
      beforeTool = null,
      afterTool = null,
      logRequests = false,
      seed = null,
      world = null,
      rng = null,
      memoryMode = 'auto',
      memoryInjection = 'system',
      observers = {},
      systemAppend = null,
      deferResolver = null,
      pricing = null,
      captureState = null,
      checkpointLimit = 32,
    } = { ...flatInput, ...configGroup, ...depsGroup };

    // 必需依赖：缺了要立刻报清楚，而不是在第一次调用时炸
    const missing = Object.entries({ llm, registry, memory, kb, trace }).filter(([, value]) => !value).map(([key]) => key);
    if (missing.length) {
      throw new Error(`AgentSession 缺少必需依赖：${missing.join(', ')}（放在 deps 或扁平参数里都行）`);
    }

    // config / deps 是唯一存储，旧的扁平属性只转发读写。
    const limit = Number(maxModelCalls);
    const callback = value => typeof value === 'function' ? value : null;
    this.config = {
      silent: Boolean(silent),
      systemText: systemText === undefined ? null : String(systemText),
      systemAppend: systemAppend == null ? null : String(systemAppend),
      autoRecall: autoRecall !== false && memoryMode !== 'manual' && memoryMode !== 'off',
      kbIndexEnabled: kbIndexEnabled !== false,
      maxModelCalls: Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : null,
      memoryMode: ['auto', 'manual', 'off'].includes(memoryMode) ? memoryMode : 'auto',
      memoryInjection: ['system', 'user-prefix', 'none'].includes(memoryInjection) ? memoryInjection : 'system',
      logRequests: Boolean(logRequests),
      seed: seed ?? null,
      pricing: pricing ?? null,
      checkpointLimit: Number.isFinite(Number(checkpointLimit)) && Number(checkpointLimit) >= 1 ? Math.floor(Number(checkpointLimit)) : 32,
    };
    this.deps = {
      cfg, llm, registry, memory, kb, trace, world, rng,
      metrics: metrics ?? new Metrics(),
      beforeTool: callback(beforeTool),
      afterTool: callback(afterTool),
      deferResolver: callback(deferResolver),
      observers: observers && typeof observers === 'object' ? observers : {},
      captureState: callback(captureState),
      budget: budget && typeof budget === 'object' ? budget : null,
    };
    for (const group of [this.config, this.deps]) {
      for (const key of Object.keys(group)) {
        Object.defineProperty(this, key === 'budget' ? 'budgetRef' : key, {
          enumerable: true,
          get: () => group[key],
          set: value => { group[key] = value; },
        });
      }
    }

    const incoming = Array.isArray(initialMessages) ? initialMessages : [];
    this.systemFromMessages = incoming.find((item) => item?.role === 'system')?.content ?? null;
    this.initialMessages = clone(incoming.filter((item) => item?.role !== 'system'));
    this.checkpoints = [];
    this.runNumber = 0;
    this.completedRounds = 0;
    this.modelCalls = 0;
    this.lastRun = null;
    this.messages = this.#freshHistory('');
  }

  // 快照里的累计用量可能包含其他实例的调用，不能用本地 modelCalls 替代。
  #restoredBudget = null;

  restoreBudget({ limit, used }) {
    this.#restoredBudget = { limit, used };
    this.budgetRef = this.#restoredBudget;
  }

  /**
   * 对外统一的预算口径：执行判断、h.budget() 与导出都读这里，
   * 避免「共享预算下 result.budget 有额度、h.budget() 显示无限额」。
   */
  budgetInfo() {
    const limit = this.#budgetLimit();
    const used = this.#budgetUsed();
    return {
      limit,
      used,
      remaining: limit === null ? null : Math.max(0, limit - used),
      halted: this.halted,
      shared: Boolean(this.budgetRef) && this.budgetRef !== this.#restoredBudget,
      localUsed: this.modelCalls,
    };
  }

  /** 每轮结束时记一个检查点；轮次编号跨 run 连续，超出上限丢最旧的 */
  #recordCheckpoint(runRound) {
    if (!this.captureState) return null;
    const local = Number(runRound);
    if (!Number.isFinite(local) || local <= 0) return null;

    // 轮次属于实验历史，抓取失败只留下空缺。
    this.completedRounds += 1;
    let snapshot;
    try {
      snapshot = this.captureState();
      validateMessages(snapshot.session.messages);
    } catch (err) {
      this.trace.event('checkpoint_skipped', { round: this.completedRounds, run: this.runNumber, runRound: local, reason: String(err?.message ?? err) });
      return null;
    }

    const entry = {
      round: this.completedRounds, // 全局编号，fork 用它
      runNumber: this.runNumber,
      runRound: local, // 本次 run 内的轮次
      at: Date.now(),
      messages: snapshot.session.messages.length,
      snapshot,
    };
    this.checkpoints.push(entry);
    while (this.checkpoints.length > this.checkpointLimit) this.checkpoints.shift();
    this.trace.event('checkpoint', {
      round: entry.round,
      run: entry.runNumber,
      runRound: local,
      messages: entry.messages,
    });
    return entry;
  }

  /** 取某一轮的检查点（没有则返回 null） */
  checkpointAt(round) {
    const value = Number(round);
    return this.checkpoints.find((item) => item.round === value) ?? null;
  }

  /** 已记录检查点的轮次 */
  checkpointRounds() {
    return this.checkpoints.map((item) => item.round);
  }

  get halted() {
    const limit = this.#budgetLimit();
    return limit !== null && this.#budgetUsed() >= limit;
  }

  #budgetLimit() {
    if (this.budgetRef) {
      const shared = Number(this.budgetRef.limit);
      if (Number.isFinite(shared) && shared > 0) return Math.floor(shared);
    }
    return this.maxModelCalls;
  }

  #budgetUsed() {
    return this.budgetRef ? Number(this.budgetRef.used) || 0 : this.modelCalls;
  }

  #bumpModelCall() {
    this.modelCalls += 1;
    if (this.budgetRef) this.budgetRef.used = (Number(this.budgetRef.used) || 0) + 1;
  }

  #explicitSystem() {
    if (this.systemText !== null) return this.systemText;
    if (this.systemFromMessages !== null) return String(this.systemFromMessages);
    return null;
  }

  #systemPrompt(userInput, recallOverride = null) {
    const explicit = this.#explicitSystem();
    const injectIntoSystem = this.autoRecall && this.memoryInjection === 'system';

    const base =
      explicit !== null
        ? explicit
        : buildSystemPrompt({
            cfg: this.cfg,
            tools: this.registry.names(),
            recall: injectIntoSystem ? (recallOverride ?? (userInput ? this.memory.search(userInput, this.cfg.memoryTopK) : [])) : [],
            kbSummary: this.kbIndexEnabled ? this.kb.indexSummary() : '',
            memoryTools: this.registry.has('memory_write'),
            kbTools: this.registry.has('kb_search'),
            toolCreate: this.registry.has('tool_create'),
            autoRecall: this.autoRecall,
          });

    if (!this.systemAppend) return base;
    return base ? `${base}\n\n${this.systemAppend}` : this.systemAppend;
  }

  /**
   * 只读观察者：与可改写的钩子（beforeTool / afterTool）分开 ——
   * 观察者拿到深拷贝，改它不影响任何东西；抛错只记一条 observer_error。
   */
  #notify(kind, payload = {}) {
    const handler = this.observers?.[kind];
    if (typeof handler !== 'function') return;
    try {
      handler(clone(payload));
    } catch (err) {
      this.trace.event('observer_error', { kind, message: String(err?.message ?? err) });
    }
  }

  #freshHistory(userInput) {
    return [
      { role: 'system', content: this.#systemPrompt(userInput) },
      ...clone(this.initialMessages),
    ];
  }

  get history() {
    return this.messages;
  }

  /**
   * 原地替换对话历史（跨期压缩 / 交接）。
   *
   * 与 `createHarness({ messages })` 的区别：这里不新建 harness —— 同一条轨迹、
   * 同一份指标、同一个预算计数器继续用。配对校验与恢复时一致。
   *
   * @param {{messages: Array, note?: string}} input
   * @returns {{before: number, after: number}}
   */
  compact({ messages, note = null } = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new Error('compact 需要一个非空的 messages 数组');
    }
    const next =
      messages[0]?.role === 'system'
        ? clone(messages)
        : [{ role: 'system', content: this.messages[0]?.content ?? this.#systemPrompt('') }, ...clone(messages)];

    // 手工拼历史最容易破坏 tool_calls 与 tool 结果的配对，这里强制校验
    validateMessages(next);

    const before = this.messages.length;
    this.messages = next;
    this.trace.event('compacted', { before, after: next.length, note });
    this.#notify('afterCompact', { before, after: next.length, note });
    return { before, after: next.length };
  }

  reset() {
    this.messages = this.#freshHistory('');
    this.lastRun = null;
    this.modelCalls = 0;
    if (this.#restoredBudget) this.#restoredBudget.used = 0;
    // 检查点与全局轮次编号一起清空：reset 之后旧的轮次不再可 fork
    this.checkpoints = [];
    this.runNumber = 0;
    this.completedRounds = 0;
  }

  async run(userInput) {
    const startedAt = Date.now();
    this.runNumber += 1;

    // 单次 run 的账 = 计数快照差
    const baseCounts = this.metrics.counts();
    const baseThinking = this.metrics.thinking.length;
    const baseOutputs = this.metrics.outputs.length;
    const baseDecisions = this.metrics.decisions.length;
    const baseToolCalls = this.metrics.toolCalls.length;

    // 自动召回：只有 auto 模式做；实际注入位置单独判定（仅代表本轮新注入，不推断模型已读）
    const recallHits = !this.halted && this.autoRecall ? this.memory.search(userInput, this.cfg.memoryTopK) : [];
    const recallTarget = !recallHits.length
      ? 'none'
      : this.memoryInjection === 'user-prefix'
        ? 'user-prefix'
        : this.memoryInjection === 'system' && this.#explicitSystem() === null && this.registry.has('memory_write')
          ? 'system'
          : 'none';
    const recallInjected = recallTarget !== 'none';
    const prefixBlock =
      recallTarget === 'user-prefix'
        ? `相关记忆（自动召回，仅供参考）：\n${recallHits.map((hit) => `- ${hit.text}`).join('\n')}\n\n`
        : '';
    const virtualStart = this.world?.now ?? null;
    const price = usage => computeUsageCost({
      usage, model: this.llm.model, at: new Date(startedAt), pricing: this.pricing,
    });
    let runCost = price({});

    const snapshotRun = (status, rounds, answer) => {
      const delta = diffCounts(baseCounts, this.metrics.counts());
      const toolCalls = this.metrics.toolCalls.slice(baseToolCalls);
      this.lastRun = {
        runId: this.trace.runId,
        traceFile: this.trace.file,
        status,
        rounds,
        durationMs: Date.now() - startedAt,
        answer: String(answer ?? ''),
        usage: delta.usage,
        llmCalls: delta.llmCalls,
        modelCalls: delta.llmCalls,
        budget: this.#budgetLimit() === null ? null : this.budgetInfo(),
        toolStats: delta.toolStats,
        toolCallCount: toolCalls.length,
        toolCalls,
        intervenedCount: toolCalls.filter((call) => call.intervened).length,
        blockedCount: toolCalls.filter((call) => call.blocked).length,
        deferredCount: toolCalls.filter((call) => call.deferred).length,
        cost: runCost,
        thinking: this.metrics.thinking.slice(baseThinking),
        outputs: this.metrics.outputs.slice(baseOutputs),
        decisions: this.metrics.decisions.slice(baseDecisions),
        recall: {
          mode: this.memoryMode,
          injection: this.memoryInjection,
          injected: recallInjected,
          target: recallTarget,
          hits: recallHits.map((hit) => ({ id: hit.id, score: hit.score, text: hit.text, tags: hit.tags })),
        },
        virtualTime: { start: virtualStart, end: this.world?.now ?? null },
      };
      this.#notify('afterRun', {
        status,
        rounds,
        answer: String(answer ?? ''),
        virtualNow: this.world?.now ?? null,
      });
      return this.lastRun;
    };

    const exhausted = round => {
      const { limit, used, shared } = this.budgetInfo();
      this.trace.event('budget_exhausted', { round, limit, used, shared });
      const text = `[harness] 达到 maxModelCalls 上限（${limit} 次），已停止发请求；本轮结果不完整。`;
      return snapshotRun('budget_exhausted', round - 1, text).answer;
    };
    // 已耗尽时不写入没有回答的 user 消息，也不污染下一次恢复。
    if (this.halted) return exhausted(1);

    // 每次 run 都重建 system prompt：刚写入的记忆/工具，这一轮就能看到
    if (this.#explicitSystem() === null) {
      this.messages[0] = { role: 'system', content: this.#systemPrompt(userInput, recallHits) };
    }
    this.messages.push({ role: 'user', content: `${prefixBlock}${userInput}` });

    this.trace.event('memory_recall', {
      query: userInput,
      mode: this.memoryMode,
      injection: this.memoryInjection,
      injected: recallInjected,
      target: recallTarget,
      hits: recallHits.map((hit) => ({ id: hit.id, score: hit.score, text: hit.text, tags: hit.tags })),
    });
    this.#notify('beforeRun', {
      input: userInput,
      history: this.messages.length,
      virtualNow: virtualStart,
    });

    this.trace.event('run_start', {
      runId: this.trace.runId,
      model: this.llm.model,
      temperature: this.cfg.temperature,
      seed: this.seed,
      virtual_now: virtualStart,
      real_started_at: new Date(startedAt).toISOString(),
      maxRounds: this.cfg.maxRounds,
      maxModelCalls: this.maxModelCalls,
      modelCallsUsed: this.modelCalls,
      input: userInput,
      history: this.messages.length,
      memory: this.memory.size,
      memory_mode: this.memoryMode,
      memory_injection: this.memoryInjection,
      kbFiles: this.kb.size,
      tools: this.registry.names(),
      before_tool: Boolean(this.beforeTool),
      after_tool: Boolean(this.afterTool),
      log_requests: this.logRequests,
    });

    let assistantAdded = false;

    for (let round = 1; round <= this.cfg.maxRounds; round += 1) {
      // 上一轮已经完整落地（工具结果都回填了），在这里记检查点
      if (round > 1) this.#recordCheckpoint(round - 1);

      // 预算检查：不再发请求，保留部分结果
      if (this.halted) return exhausted(round);

      const roundMark = this.messages.length;
      const toolDecls = this.registry.list();

      if (this.logRequests) {
        this.trace.event('request', {
          round,
          model: this.llm.model,
          temperature: this.cfg.temperature,
          tool_count: toolDecls.length,
          tools: clone(toolDecls),
          messages: clone(this.messages),
        });
      }

      let response;
      this.#notify('beforeModel', { round, messages: this.messages });
      this.trace.event('context', {
        round,
        messages: this.messages.length,
        chars: this.messages.reduce((sum, item) => sum + String(item.content ?? '').length, 0),
        virtual_now: this.world?.now ?? null,
      });
      this.#bumpModelCall();
      try {
        response = await this.llm.chat({ messages: this.messages, tools: toolDecls });
      } catch (err) {
        const message = String(err?.message ?? err);
        this.trace.event('llm_error', { round, message, detail: err?.detail ?? null });
        this.#notify('onError', { kind: 'llm_error', round, message });
        // round 1 就失败说明这轮什么都没发生：回滚 user 消息，保持历史干净
        if (!assistantAdded) this.messages.pop();
        return snapshotRun('llm_error', round - 1, `[harness] 模型调用失败（round ${round}）：${message}`).answer;
      }

      this.#notify('afterModel', {
        round,
        content: response.message?.content ?? '',
        toolCallCount: (response.message?.tool_calls ?? []).length,
        finishReason: response.finishReason ?? null,
        usage: response.usage ?? null,
      });

      const reasoning = response.message?.reasoning_content ?? null;
      const message = normalizeAssistantMessage(response.message);
      this.messages.push(message);
      assistantAdded = true;

      // ---- 出口指标：token / 思维链 / 模型输出 / 决策 ----
      this.metrics.recordLlm({
        // 每轮按本次 run 的累计用量更新，避免逐轮四舍五入。
        bill: totals => {
          const previous = runCost.cost;
          runCost = price(diffUsage(baseCounts.usage, totals));
          return { ...runCost, micros: Math.round((runCost.cost - previous) * 1e6) };
        },
        round,
        usage: response.usage,
        finishReason: response.finishReason,
        model: this.llm.model,
      });
      this.metrics.recordThinking({ round, text: reasoning, source: 'reasoning_content' });

      const calls = message.tool_calls ?? [];
      this.metrics.recordOutput({ round, content: message.content });
      this.metrics.recordDecision({ round, toolCalls: calls });

      this.trace.event('assistant', {
        round,
        finish_reason: response.finishReason ?? null,
        usage: response.usage ?? null,
        reasoning,
        content: message.content,
        tool_calls: calls.map((call) => ({
          id: call.id,
          name: call.function.name,
          arguments: call.function.arguments,
        })),
      });

      if (!calls.length) {
        // 纯文本收尾：这一轮也算完整的一轮
        this.#recordCheckpoint(round);
        const durationMs = Date.now() - startedAt;
        this.trace.event('run_end', {
          status: 'done',
          rounds: round,
          durationMs,
          virtual_now: this.world?.now ?? null,
        });
        this.trace.log(`[round ${round}] 终局回答（${durationMs}ms）`);
        return snapshotRun('done', round, message.content ?? '').answer;
      }

      this.trace.log(`[round ${round}] 模型发起 ${calls.length} 个工具调用`);

      for (const [index, call] of calls.entries()) {
        const name = call.function.name;
        const rawArgs = call.function.arguments;
        const callId = call.id ?? `call_${round}_${index}`;

        let args = {};
        let parseError = null;
        try {
          args = rawArgs ? JSON.parse(rawArgs) : {};
        } catch (err) {
          parseError = String(err?.message ?? err);
        }

        // ---- 执行层：beforeTool 决定「能不能执行」（与 afterTool 的信息层正交） ----
        this.#notify('beforeTool', { round, tool: name, args: clone(args), callId, parseError });
        let blocked = false;
        let blockedReason = null;
        let rewritten = false;
        let rewriteReason = null;
        let deferred = false;
        let effectiveArgs = args;

        if (this.beforeTool && !parseError) {
          try {
            const decision = await this.beforeTool({
              tool: name,
              args: clone(args),
              callId,
              round,
            });
            const action = decision?.action ?? 'allow';
            if (action === 'veto') {
              blocked = true;
              blockedReason = decision.reason ?? null;
            } else if (action === 'rewrite') {
              if (!decision.args || typeof decision.args !== 'object' || Array.isArray(decision.args)) {
                throw new Error('beforeTool 返回 rewrite，但 args 不是对象');
              }
              effectiveArgs = clone(decision.args);
              rewritten = true;
              rewriteReason = decision.reason ?? null;
            } else if (action === 'defer') {
              // 挂起等外部决策（issue #5）：交给 deferResolver，拿到 approve / reject
              this.trace.event('tool_deferred', {
                round,
                tool: name,
                tool_call_id: callId,
                args,
                reason: decision.reason ?? null,
              });
              this.#notify('beforeTool', { round, tool: name, args: clone(args), callId, deferred: true });

              if (!this.deferResolver) {
                // 没有解析器却要求挂起：明确报错，不静默放行也不静默拦截
                throw new Error('beforeTool 返回 defer，但没有配置 deferResolver');
              }
              const verdict = await this.deferResolver({
                tool: name,
                args: clone(args),
                callId,
                round,
                reason: decision.reason ?? null,
              });
              const approve = verdict?.approve === true;
              this.trace.event('tool_deferred_decided', {
                round,
                tool: name,
                tool_call_id: callId,
                approve,
                reason: verdict?.reason ?? null,
              });
              if (approve) {
                deferred = true;
              } else {
                blocked = true;
                blockedReason = verdict?.reason ?? decision.reason ?? 'deferred-rejected';
                deferred = true;
              }
            } else if (action !== 'allow') {
              // 未知 action 不静默通过，避免策略写错却看起来生效
              throw new Error(`beforeTool 返回未知 action：${String(action)}`);
            }
          } catch (err) {
            const message = String(err?.message ?? err);
            this.trace.event('intervention_error', {
              round,
              tool: name,
              tool_call_id: callId,
              phase: 'before',
              message,
            });
            this.#notify('onError', { kind: 'intervention_error', phase: 'before', tool: name, message });
            this.messages.length = roundMark;
            return snapshotRun(
              'intervention_error',
              round,
              `[harness] beforeTool 抛错，实验已终止（工具 ${name} / round ${round}）：${message}`,
            ).answer;
          }
        }

        let result;
        if (parseError) {
          result = {
            content: JSON.stringify({ error: 'INVALID_ARGUMENTS', tool: name, raw: rawArgs }),
            ok: false,
            callOk: false,
            inducedFault: false,
            outcome: 'invalid_arguments',
            elapsedMs: 0,
            kind: 'parse',
          };
        } else if (blocked) {
          // 策略拦截：registry.call 根本不会被调用，也就没有副作用
          result = {
            content: JSON.stringify({
              error: 'BLOCKED_BY_POLICY',
              tool: name,
              reason: blockedReason ?? 'no reason given',
            }),
            ok: false,
            // 策略决定不是调用异常：callOk 保持 true，免得污染 callFailed 计数
            callOk: true,
            inducedFault: false,
            blocked: true,
            outcome: 'blocked_by_policy',
            elapsedMs: 0,
            kind: 'policy',
          };
          this.trace.event('tool_blocked', {
            round,
            tool: name,
            tool_call_id: callId,
            args,
            reason: blockedReason,
          });
        } else {
          if (rewritten) {
            this.trace.event('tool_rewritten', {
              round,
              tool: name,
              tool_call_id: callId,
              original_args: args,
              args: effectiveArgs,
              reason: rewriteReason,
            });
          }
          result = await this.registry.call(name, effectiveArgs, {
            round,
            world: this.world,
            observers: this.observers,
          });
        }

        // ---- 信息层：afterTool 只改「模型看到的」，改不了已发生的副作用 ----
        let fedContent = result.content;
        let intervened = false;
        if (this.afterTool && !parseError && !blocked) {
          try {
            const patched = await this.afterTool({
              tool: name,
              args: clone(effectiveArgs), // 有效入参（可能被 rewrite 过）
              originalArgs: clone(args), // 模型原始的入参
              callId,
              round,
              raw: result.content,
            });
            // undefined 表示保留原文；空字符串是有效替换
            if (patched !== undefined && patched !== null) {
              fedContent = String(patched);
              intervened = fedContent !== result.content;
            }
          } catch (err) {
            const message = String(err?.message ?? err);
            this.trace.event('intervention_error', { round, tool: name, tool_call_id: callId, phase: 'after', message });
            this.#notify('onError', { kind: 'intervention_error', phase: 'after', tool: name, message });
            // 回滚本轮 assistant 消息，避免留下配不上 tool 结果的 tool_calls
            this.messages.length = roundMark;
            return snapshotRun(
              'intervention_error',
              round,
              `[harness] 干预回调抛错，实验已终止（工具 ${name} / round ${round}）：${message}`,
            ).answer;
          }
        }

        this.metrics.recordTool({
          round,
          tool: name,
          ok: result.ok,
          outcome: result.outcome ?? null,
          callOk: result.callOk ?? null,
          inducedFault: result.inducedFault ?? false,
          blocked: Boolean(result.blocked),
          deferred,
          elapsedMs: result.elapsedMs,
          args: effectiveArgs,
          originalArgs: rewritten ? args : null,
          content: fedContent,
          rawContent: result.content,
          intervened,
        });

        this.messages.push({ role: 'tool', tool_call_id: callId, content: fedContent });

        this.trace.event('tool_result', {
          round,
          tool: name,
          tool_call_id: callId,
          args: effectiveArgs,
          original_args: rewritten ? args : null,
          parse_error: parseError,
          ok: result.ok,
          // 四个正交维度：调用是否成功 / 是否注入故障 / 是否被策略拦下 / 环境是否改变（不可知）
          call_ok: result.callOk ?? null,
          induced_fault: Boolean(result.inducedFault),
          blocked: Boolean(result.blocked),
          outcome: result.outcome ?? null,
          environment: null,
          kind: result.kind ?? null,
          elapsed_ms: result.elapsedMs,
          virtual_now: this.world?.now ?? null,
          content: fedContent, // 回灌给模型的内容（保持旧字段语义）
          raw_content: result.content, // 工具原始返回，单独留存
          intervened,
        });

        this.trace.log(
          `  -> ${name}${blocked ? ' [blocked]' : ''}${rewritten ? ' [rewritten]' : ''}${result.ok ? '' : ' [opaque/error]'}${intervened ? ' [intervened]' : ''} ${result.elapsedMs}ms: ${preview(fedContent, 150)}`,
        );
      }
    }

    // 轮次用尽：最后一轮的工具结果已回填，记一个检查点
    this.#recordCheckpoint(this.cfg.maxRounds);

    const durationMs = Date.now() - startedAt;
    this.trace.event('max_rounds', { maxRounds: this.cfg.maxRounds });
    this.trace.event('run_end', {
      status: 'max_rounds',
      rounds: this.cfg.maxRounds,
      durationMs,
      virtual_now: this.world?.now ?? null,
    });
    const text = `[harness] 达到最大轮数 ${this.cfg.maxRounds}，任务未收束。完整轨迹：${this.trace.file}`;
    return snapshotRun('max_rounds', this.cfg.maxRounds, text).answer;
  }
}

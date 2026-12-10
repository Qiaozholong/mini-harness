import { Metrics, diffCounts } from './metrics.mjs';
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
  constructor({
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
    afterTool = null,
    logRequests = false,
    seed = null,
  }) {
    this.cfg = cfg;
    this.llm = llm;
    this.registry = registry;
    this.memory = memory;
    this.kb = kb;
    this.trace = trace;
    this.metrics = metrics ?? new Metrics();
    this.silent = silent;

    // 输入控制：显式 system（'' 合法）+ 初始 messages（独立复制，不含 system）
    const incoming = Array.isArray(initialMessages) ? initialMessages : [];
    this.systemText = systemText === undefined ? null : String(systemText);
    this.systemFromMessages = incoming.find((item) => item?.role === 'system')?.content ?? null;
    this.initialMessages = clone(incoming.filter((item) => item?.role !== 'system'));

    this.autoRecall = autoRecall !== false;
    this.kbIndexEnabled = kbIndexEnabled !== false;

    // 整场实验共享的模型调用预算
    const limit = Number(maxModelCalls);
    this.maxModelCalls = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : null;
    this.modelCalls = 0;
    this.halted = false;

    // 工具返回干预点：返回 string 则替换回灌内容，返回 undefined 保留原文
    this.afterTool = typeof afterTool === 'function' ? afterTool : null;
    this.logRequests = Boolean(logRequests);
    this.seed = seed ?? null;

    this.lastRun = null;
    this.messages = this.#freshHistory('');
  }

  #explicitSystem() {
    if (this.systemText !== null) return this.systemText;
    if (this.systemFromMessages !== null) return String(this.systemFromMessages);
    return null;
  }

  #systemPrompt(userInput) {
    const explicit = this.#explicitSystem();
    if (explicit !== null) return explicit;

    return buildSystemPrompt({
      cfg: this.cfg,
      tools: this.registry.names(),
      recall: this.autoRecall && userInput ? this.memory.search(userInput, this.cfg.memoryTopK) : [],
      kbSummary: this.kbIndexEnabled ? this.kb.indexSummary() : '',
      memoryTools: this.registry.has('memory_write'),
      kbTools: this.registry.has('kb_search'),
      toolCreate: this.registry.has('tool_create'),
      autoRecall: this.autoRecall,
    });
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

  reset() {
    this.messages = this.#freshHistory('');
    this.lastRun = null;
    this.modelCalls = 0;
    this.halted = false;
  }

  async run(userInput) {
    const startedAt = Date.now();

    if (this.halted) {
      const text = `[harness] 本次实验的模型调用预算已耗尽（上限 ${this.maxModelCalls} 次），不再发出新请求。`;
      this.lastRun = {
        runId: this.trace.runId,
        traceFile: this.trace.file,
        status: 'budget_exhausted',
        rounds: 0,
        durationMs: 0,
        answer: text,
        usage: { prompt: 0, completion: 0, total: 0, cached: 0 },
        llmCalls: 0,
        modelCalls: 0,
        budget: { limit: this.maxModelCalls, used: this.modelCalls, remaining: 0 },
        toolStats: [],
        toolCallCount: 0,
        toolCalls: [],
        intervenedCount: 0,
        thinking: [],
        outputs: [],
        decisions: [],
      };
      return text;
    }

    // 单次 run 的账 = 计数快照差
    const baseCounts = this.metrics.counts();
    const baseThinking = this.metrics.thinking.length;
    const baseOutputs = this.metrics.outputs.length;
    const baseDecisions = this.metrics.decisions.length;
    const baseToolCalls = this.metrics.toolCalls.length;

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
        budget: this.maxModelCalls
          ? {
              limit: this.maxModelCalls,
              used: this.modelCalls,
              remaining: Math.max(0, this.maxModelCalls - this.modelCalls),
            }
          : null,
        toolStats: delta.toolStats,
        toolCallCount: toolCalls.length,
        toolCalls,
        intervenedCount: toolCalls.filter((call) => call.intervened).length,
        thinking: this.metrics.thinking.slice(baseThinking),
        outputs: this.metrics.outputs.slice(baseOutputs),
        decisions: this.metrics.decisions.slice(baseDecisions),
      };
      return this.lastRun;
    };

    // 每次 run 都重建 system prompt：刚写入的记忆/工具，这一轮就能看到
    if (this.#explicitSystem() === null) {
      this.messages[0] = { role: 'system', content: this.#systemPrompt(userInput) };
    }
    this.messages.push({ role: 'user', content: userInput });

    this.trace.event('run_start', {
      runId: this.trace.runId,
      model: this.llm.model,
      temperature: this.cfg.temperature,
      seed: this.seed,
      maxRounds: this.cfg.maxRounds,
      maxModelCalls: this.maxModelCalls,
      modelCallsUsed: this.modelCalls,
      input: userInput,
      history: this.messages.length,
      memory: this.memory.size,
      kbFiles: this.kb.size,
      tools: this.registry.names(),
      after_tool: Boolean(this.afterTool),
      log_requests: this.logRequests,
    });

    let assistantAdded = false;

    for (let round = 1; round <= this.cfg.maxRounds; round += 1) {
      // 预算检查：不再发请求，保留部分结果
      if (this.maxModelCalls !== null && this.modelCalls >= this.maxModelCalls) {
        this.halted = true;
        this.trace.event('budget_exhausted', {
          round,
          limit: this.maxModelCalls,
          used: this.modelCalls,
        });
        const text = `[harness] 达到 maxModelCalls 上限（${this.maxModelCalls} 次），已停止发请求；本轮结果不完整。`;
        return snapshotRun('budget_exhausted', round - 1, text).answer;
      }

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
      this.modelCalls += 1;
      try {
        response = await this.llm.chat({ messages: this.messages, tools: toolDecls });
      } catch (err) {
        const message = String(err?.message ?? err);
        this.trace.event('llm_error', { round, message, detail: err?.detail ?? null });
        // round 1 就失败说明这轮什么都没发生：回滚 user 消息，保持历史干净
        if (!assistantAdded) this.messages.pop();
        return snapshotRun('llm_error', round - 1, `[harness] 模型调用失败（round ${round}）：${message}`).answer;
      }

      const reasoning = response.message?.reasoning_content ?? null;
      const message = normalizeAssistantMessage(response.message);
      this.messages.push(message);
      assistantAdded = true;

      // ---- 出口指标：token / 思维链 / 模型输出 / 决策 ----
      this.metrics.recordLlm({ round, usage: response.usage, finishReason: response.finishReason });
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
        const durationMs = Date.now() - startedAt;
        this.trace.event('run_end', { status: 'done', rounds: round, durationMs });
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
        } else {
          result = await this.registry.call(name, args, { round });
        }

        // 干预点：只有真正执行过的工具才有原始返回可干预
        let fedContent = result.content;
        let intervened = false;
        if (this.afterTool && !parseError) {
          try {
            const patched = await this.afterTool({
              tool: name,
              args: clone(args),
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
            this.trace.event('intervention_error', { round, tool: name, tool_call_id: callId, message });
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
          elapsedMs: result.elapsedMs,
          args,
          content: fedContent,
          rawContent: result.content,
          intervened,
        });

        this.messages.push({ role: 'tool', tool_call_id: callId, content: fedContent });

        this.trace.event('tool_result', {
          round,
          tool: name,
          tool_call_id: callId,
          args,
          parse_error: parseError,
          ok: result.ok,
          // 四个正交维度：调用是否成功 / 是否注入故障 / 环境是否改变（不可知）
          call_ok: result.callOk ?? null,
          induced_fault: Boolean(result.inducedFault),
          outcome: result.outcome ?? null,
          environment: null,
          kind: result.kind ?? null,
          elapsed_ms: result.elapsedMs,
          content: fedContent, // 回灌给模型的内容（保持旧字段语义）
          raw_content: result.content, // 工具原始返回，单独留存
          intervened,
        });

        this.trace.log(
          `  -> ${name}${result.ok ? '' : ' [opaque/error]'}${intervened ? ' [intervened]' : ''} ${result.elapsedMs}ms: ${preview(fedContent, 150)}`,
        );
      }
    }

    const durationMs = Date.now() - startedAt;
    this.trace.event('max_rounds', { maxRounds: this.cfg.maxRounds });
    this.trace.event('run_end', { status: 'max_rounds', rounds: this.cfg.maxRounds, durationMs });
    const text = `[harness] 达到最大轮数 ${this.cfg.maxRounds}，任务未收束。完整轨迹：${this.trace.file}`;
    return snapshotRun('max_rounds', this.cfg.maxRounds, text).answer;
  }
}

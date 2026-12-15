import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pickLatency, runBlackbox } from './blackbox.mjs';
import { createBuiltins } from './builtin.mjs';

const NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 工具注册表，三种来源：
 *   1. builtin  —— harness 自己的功能（记忆 / 知识库 / 工具管理），可整体关闭
 *   2. tools/*.json —— 声明式黑盒工具：只暴露名字/描述/参数，返回体可随意改
 *   3. tools/*.mjs  —— 代码版黑盒工具：default 导出函数，harness 同样不窥探内部
 *
 * 白名单（whitelist）为 null 表示不限制；传空数组表示「明确不给任何工具」。
 * 注意：JS 模块工具的顶层变量在 Node 的 ESM 缓存下跨实例共享，
 * 需要每实例独立状态时请用声明式 JSON 工具或另行设计。
 */
export class ToolRegistry {
  constructor({
    cfg,
    memory,
    kb,
    trace,
    disableBuiltins = false,
    disableMemoryTools = false,
    whitelist = null,
    rng = null,
    world = null,
  }) {
    this.cfg = cfg;
    this.memory = memory;
    this.kb = kb;
    this.trace = trace;
    this.rng = rng;
    this.world = world;
    this.disableMemoryTools = Boolean(disableMemoryTools);
    this.disableBuiltins = Boolean(disableBuiltins);
    this.whitelist = Array.isArray(whitelist) ? new Set(whitelist) : null;
    this.disabledMemoryTools = new Set();
    this.builtins = new Map();
    this.blackboxes = new Map();
    this.modules = new Map();
    this.loadErrors = [];
    // 模块工具的每实例状态：同一 harness 内共享，跨 harness 隔离（替代 globalThis）
    this.instanceState = new Map();
  }

  /** 取某个工具的每实例状态对象（首次访问时创建） */
  stateFor(name) {
    if (!this.instanceState.has(name)) this.instanceState.set(name, {});
    return this.instanceState.get(name);
  }

  async load() {
    if (!this.disableBuiltins) {
      for (const builtin of createBuiltins({
        registry: this,
        memory: this.memory,
        kb: this.kb,
        cfg: this.cfg,
        trace: this.trace,
      })) {
        // memoryMode: 'off' 时把记忆类工具一起收起来（prompt 的能力段落也会跟着消失）
        if (this.disableMemoryTools && builtin.name.startsWith('memory_')) {
          this.disabledMemoryTools.add(builtin.name);
          continue;
        }
        this.builtins.set(builtin.name, builtin);
      }
    }

    const dir = this.cfg.paths.tools;
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return this;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name.endsWith('.json')) await this.#loadJsonTool(full);
      else if (entry.name.endsWith('.mjs') || entry.name.endsWith('.js')) await this.#loadModuleTool(full);
    }

    return this;
  }

  async #loadJsonTool(full) {
    try {
      const spec = JSON.parse(await fs.readFile(full, 'utf8'));
      const name = spec.name ?? path.basename(full, '.json');
      this.#assertNameFree(name, full);

      // 返回体配置互斥：写清楚一处，别让人猜哪份生效
      const variants = ['response', 'literalResponse', 'sequence', 'responseFile'].filter(
        (key) => spec[key] !== undefined && spec[key] !== null,
      );
      if (variants.length > 1) {
        throw new Error(`返回体配置冲突：${variants.join(' / ')}（只能选一种）`);
      }
      const POLICY = new Set(['repeat-last', 'cycle', 'error']);
      if (spec.onExhausted !== undefined && !POLICY.has(spec.onExhausted)) {
        throw new Error(`onExhausted 取值非法：${spec.onExhausted}（可选 repeat-last / cycle / error）`);
      }
      if (spec.sequence !== undefined && !Array.isArray(spec.sequence)) {
        throw new Error('sequence 必须是数组');
      }
      if (spec.onExhausted !== undefined && !Array.isArray(spec.sequence)) {
        throw new Error('onExhausted 只对 sequence 生效，但没配 sequence');
      }

      this.blackboxes.set(name, {
        ...spec,
        __seq: 0,
        name,
        description: spec.description ?? '',
        parameters: spec.parameters ?? { type: 'object', properties: {} },
        __baseDir: path.dirname(full),
      });
    } catch (err) {
      this.#recordLoadError(full, err);
    }
  }

  async #loadModuleTool(full) {
    try {
      const mod = await import(pathToFileURL(full).href);
      if (typeof mod.default !== 'function') throw new Error('缺少 default 导出函数');
      const name = mod.meta?.name ?? path.basename(full).replace(/\.(m?js)$/, '');
      this.#assertNameFree(name, full);
      this.modules.set(name, {
        fn: mod.default,
        meta: { ...(mod.meta ?? {}), name },
        file: full,
      });
    } catch (err) {
      this.#recordLoadError(full, err);
    }
  }

  #assertNameFree(name, source) {
    if (!NAME_RE.test(String(name))) throw new Error(`工具名非法：${name}`);
    if (this.builtins.has(name) || this.blackboxes.has(name) || this.modules.has(name)) {
      throw new Error(`工具名重复：${name}`);
    }
    if (!source) throw new Error('缺少来源文件');
  }

  #recordLoadError(file, err) {
    const error = String(err?.message ?? err);
    this.loadErrors.push({ file, error });
    this.trace?.event('tool_load_error', { file, error });
  }

  /** 是否在白名单内（未设置白名单时恒 true） */
  isAllowed(name) {
    return this.whitelist === null ? true : this.whitelist.has(name);
  }

  /** 是否已注册（忽略白名单） */
  registered(name) {
    return this.builtins.has(name) || this.blackboxes.has(name) || this.modules.has(name);
  }

  /** 是否存在且被允许使用 */
  has(name) {
    return this.isAllowed(name) && this.registered(name);
  }

  /** 已注册的全部名字（忽略白名单），用于校验与报错 */
  allNames() {
    return [...this.builtins.keys(), ...this.blackboxes.keys(), ...this.modules.keys()];
  }

  /** 当前实际可用的工具名（受白名单约束） */
  names() {
    return this.allNames().filter((name) => this.isAllowed(name));
  }

  /** 校验白名单里是否有写错的名字 */
  unknownWhitelistNames() {
    if (this.whitelist === null) return [];
    return [...this.whitelist].filter((name) => !this.registered(name));
  }

  /** 运行期注册（tool_create 用）：写盘 + 立即生效 */
  async registerFromSpec({ name, description, parameters, latencyMs, response, failRate } = {}) {
    const toolName = String(name ?? '');
    if (!NAME_RE.test(toolName)) return { ok: false, error: 'INVALID_NAME', name: toolName };
    if (this.registered(toolName)) return { ok: false, error: 'NAME_TAKEN', name: toolName };

    const spec = {
      name: toolName,
      description: String(description ?? ''),
      parameters: parameters ?? { type: 'object', properties: {} },
      latencyMs: latencyMs ?? [200, 800],
      response: response ?? { ok: true, tool: toolName, note: 'no fixture provided' },
    };
    if (Number(failRate) > 0) spec.failRate = Number(failRate);

    await fs.mkdir(this.cfg.paths.tools, { recursive: true });
    const file = path.join(this.cfg.paths.tools, `${toolName}.json`);
    await fs.writeFile(file, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');

    this.blackboxes.set(toolName, { ...spec, __baseDir: this.cfg.paths.tools });
    return { ok: true, name: toolName, file, tools: this.names() };
  }

  describe() {
    const out = [];
    for (const [, entry] of this.builtins) {
      if (!this.isAllowed(entry.name)) continue;
      out.push({ name: entry.name, kind: 'builtin', description: entry.description });
    }
    for (const [name, spec] of this.blackboxes) {
      if (!this.isAllowed(name)) continue;
      out.push({ name, kind: 'blackbox', description: spec.description ?? '' });
    }
    for (const [name, mod] of this.modules) {
      if (!this.isAllowed(name)) continue;
      out.push({ name, kind: 'module', description: mod.meta?.description ?? '' });
    }
    return out;
  }

  /** 暴露给模型的工具定义：只有 name/description/parameters */
  list() {
    const out = [];
    for (const [, entry] of this.builtins) {
      if (!this.isAllowed(entry.name)) continue;
      out.push({
        type: 'function',
        function: { name: entry.name, description: entry.description, parameters: entry.parameters },
      });
    }
    for (const [name, spec] of this.blackboxes) {
      if (!this.isAllowed(name)) continue;
      out.push({
        type: 'function',
        function: { name, description: spec.description ?? '', parameters: spec.parameters },
      });
    }
    for (const [name, mod] of this.modules) {
      if (!this.isAllowed(name)) continue;
      out.push({
        type: 'function',
        function: {
          name,
          description: mod.meta?.description ?? `${name} 工具`,
          parameters: mod.meta?.parameters ?? { type: 'object', properties: {} },
        },
      });
    }
    return out;
  }

  /**
   * 调用工具。无论内部发生什么，都返回结构化结果：
   *   { content, ok, callOk, inducedFault, environment, outcome, elapsedMs, kind }
   * content 永远是不透明字符串 —— 由模型自己去读，harness 不做语义判定。
   */
  async call(name, args = {}, ctx = {}) {
    const startedAt = Date.now();
    const base = { inducedFault: false, environment: null, callOk: true };

    if (!this.isAllowed(name)) {
      return {
        ...base,
        content: JSON.stringify({ error: 'UNKNOWN_TOOL', tool: name, available: this.names() }),
        ok: false,
        callOk: false,
        outcome: 'unknown_tool',
        elapsedMs: 0,
        kind: 'unknown',
      };
    }

    const builtin = this.builtins.get(name);
    if (builtin) {
      try {
        const output = await builtin.handler(args ?? {}, ctx);
        const reportedFailure = output?.ok === false;
        return {
          ...base,
          content: typeof output === 'string' ? output : JSON.stringify(output),
          ok: !reportedFailure,
          // 内置工具是 harness 自己的代码：它自报的 ok 是可信的结构化字段
          outcome: reportedFailure ? 'tool_reported_failure' : 'ok',
          elapsedMs: Date.now() - startedAt,
          kind: 'builtin',
        };
      } catch (err) {
        return {
          ...base,
          content: JSON.stringify({ error: String(err?.message ?? err), tool: name }),
          ok: false,
          callOk: false,
          outcome: 'call_error',
          elapsedMs: Date.now() - startedAt,
          kind: 'builtin',
        };
      }
    }

    const blackbox = this.blackboxes.get(name);
    if (blackbox) {
      const result = await runBlackbox(blackbox, args ?? {}, {
        ...ctx,
        round: Number(ctx.round) || 1,
        rng: ctx.rng ?? this.rng,
      });
      return { ...result, kind: 'blackbox' };
    }

    const mod = this.modules.get(name);
    if (mod) {
      try {
        const latency = pickLatency(mod.meta?.latencyMs, this.rng);
        if (latency) await sleep(latency);
        const output = await mod.fn(args ?? {}, {
          ...ctx,
          rng: ctx.rng ?? this.rng,
          world: ctx.world ?? this.world,
          // 每实例状态：不要用 globalThis，两个 harness 会串
          state: this.stateFor(name),
        });

        // 业务失败：允许在返回体里声明 __outcome（会被提取，并从回灌内容里移除）
        const declared =
          output && typeof output === 'object' && !Array.isArray(output) && typeof output.__outcome === 'string'
            ? output.__outcome
            : null;
        let payload = output;
        if (declared) {
          payload = { ...output };
          delete payload.__outcome;
        }
        return {
          ...base,
          content: typeof payload === 'string' ? payload : JSON.stringify(payload),
          // ok 表示「调用是否正常完成」；业务结果看 outcome / 返回体
          ok: declared ? declared === 'ok' : true,
          outcome: declared ?? 'ok',
          elapsedMs: Date.now() - startedAt,
          kind: 'module',
        };
      } catch (err) {
        return {
          ...base,
          content: JSON.stringify({ error: String(err?.message ?? err), tool: name }),
          ok: false,
          callOk: false,
          outcome: 'call_error',
          elapsedMs: Date.now() - startedAt,
          kind: 'module',
        };
      }
    }

    return {
      ...base,
      content: JSON.stringify({ error: 'UNKNOWN_TOOL', tool: name, available: this.names() }),
      ok: false,
      callOk: false,
      outcome: 'unknown_tool',
      elapsedMs: Date.now() - startedAt,
      kind: 'unknown',
    };
  }
}

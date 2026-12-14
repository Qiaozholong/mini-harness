import { isDeepStrictEqual } from 'node:util';

/**
 * 快照 / 恢复 / 分叉。
 *
 * 目标：能从「一半」继续跑，而不必重放前面所有 API 调用。
 * 边界：快照只覆盖 harness 自己持有的状态；外部世界与远端模型不在其中，
 * 无法恢复的项在 NOT_RESTORABLE 里逐条写明，快照本身也带着这份清单。
 */
export const SNAPSHOT_KIND = 'mini-harness/snapshot';
export const SNAPSHOT_VERSION = 1;

export const NOT_RESTORABLE = [
  '远端模型状态：同一份 messages 重放不保证逐字复现（temperature > 0 时尤其如此）',
  'tools/*.mjs 的模块顶层状态：Node 的 ESM 缓存导致跨实例共享，不进快照',
  '工具已对外部世界产生的副作用：不可回滚，快照只记录 harness 看到的结果',
  '墙钟时间：恢复后真实计时重新开始，真实耗时不与原来对齐（虚拟时间在 virtualTime 里，会一并恢复）',
  '钩子与决策函数（beforeTool / afterTool / deferResolver / transport）：恢复时需调用方重新提供',
  'API key 与任何鉴权信息：不入快照',
];

const clone = (value) => (value === undefined ? value : structuredClone(value));

/**
 * 校验工具调用与结果的配对关系。
 * 消息编辑（导出→改→导入）最容易破坏这里，所以恢复与分叉前都强制过一遍。
 */
export function validateMessages(messages) {
  if (!Array.isArray(messages)) throw new Error('messages 必须是数组');

  const errors = [];
  let pending = [];

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index] ?? {};
    if (message.role === 'assistant') {
      if (pending.length) {
        errors.push(`index ${index}：上一个 assistant 的 tool_calls 还没回填：${pending.join(', ')}`);
      }
      pending = (message.tool_calls ?? []).map((call) => call?.id ?? '(missing id)');
    } else if (message.role === 'tool') {
      const position = pending.indexOf(message.tool_call_id);
      if (position === -1) {
        errors.push(`index ${index}：tool 消息的 tool_call_id=${message.tool_call_id} 找不到对应的 tool_calls`);
      } else {
        pending.splice(position, 1);
      }
    } else if (message.role === 'user' && pending.length) {
      errors.push(`index ${index}：新的 user 消息之前仍有未回填的 tool_calls：${pending.join(', ')}`);
    }
  }

  if (pending.length) errors.push(`结尾处仍有未回填的 tool_calls：${pending.join(', ')}`);

  if (errors.length) {
    throw new Error(`消息配对校验失败（共 ${errors.length} 处）：\n- ${errors.join('\n- ')}`);
  }
  return true;
}

/**
 * 截断到第 round 轮结束（含该轮的 tool 结果），用于从中间分叉。
 * round 从 1 开始；round 超出范围则原样返回。
 */
export function truncateAfterRound(messages, round) {
  const limit = Number(round);
  if (!Number.isFinite(limit) || limit <= 0) return [...messages];
  let seen = 0;
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index]?.role === 'assistant') {
      seen += 1;
      if (seen === limit + 1) return messages.slice(0, index);
    }
  }
  return [...messages];
}

// 拒绝会在 JSON 往返时悄悄丢失的状态（如 Map、函数或循环引用）。
function snapshotToolState(registry) {
  const state = Object.fromEntries(registry?.instanceState ?? []);
  try {
    const copy = JSON.parse(JSON.stringify(state));
    if (isDeepStrictEqual(state, copy)) return copy;
  } catch (cause) {
    throw new Error('ctx.state 无法序列化为 JSON', { cause });
  }
  throw new Error('ctx.state 经 JSON 往返后发生变化');
}

/** 抓取当前 harness 的状态快照（纯 JSON，可落盘、可跨进程） */
export function captureSnapshot({ cfg, session, metrics, memory, registry, rng, world = null }) {
  const blackboxes = registry?.blackboxes ? [...registry.blackboxes.entries()] : [];
  const sequenceCounters = {};
  for (const [name, spec] of blackboxes) {
    const used = Number(spec.__seq) || 0;
    if (used > 0) sequenceCounters[name] = used;
  }

  return {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    createdAt: new Date().toISOString(),
    config: {
      model: cfg.model,
      temperature: cfg.temperature,
      maxRounds: cfg.maxRounds,
      maxModelCalls: session.maxModelCalls,
      memoryTopK: cfg.memoryTopK,
      autoRecall: session.autoRecall,
      // 记忆模式与注入位置必须进快照：否则 off/manual 恢复后会退回 auto（issue #22）
      memoryToolsEnabled: registry.has('memory_search'),
      memoryMode: session.memoryMode ?? null,
      memoryInjection: session.memoryInjection ?? null,
      kbIndexEnabled: session.kbIndexEnabled,
      systemText: session.systemText ?? session.systemFromMessages,
      systemAppend: session.systemAppend ?? null,
      whitelist: registry?.whitelist ? [...registry.whitelist] : null,
      disableBuiltins: Boolean(registry?.disableBuiltins),
      seed: rng?.seed ?? null,
    },
    session: {
      messages: clone(session.messages),
      modelCalls: session.modelCalls,
      halted: Boolean(session.halted),
      sharedBudget: session.budgetRef ? { limit: session.budgetRef.limit, used: session.budgetRef.used } : null,
    },
    rng: rng?.getState ? rng.getState() : null,
    memory: { records: clone(memory?.records ?? []) },
    metrics: metrics?.dump ? metrics.dump() : null,
    tools: { sequenceCounters, instanceState: snapshotToolState(registry) },
    virtualTime: world?.dump ? world.dump() : null,
    notRestorable: [...NOT_RESTORABLE],
  };
}

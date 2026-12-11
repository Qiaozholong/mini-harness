/**
 * 世界（World）：给「长期任务 / 环境模拟」提供一个每-harness 实例共享的对象。
 *
 * 三件事分开记，避免把「读数」「动作」「状态」混成一个数：
 *   observations —— 传感器读数（工具观察到了什么）
 *   actions      —— 执行器效果（工具让世界发生了什么）
 *   state        —— 外部实验脚本自己约定的真实状态
 *
 * 虚拟时钟与真实耗时分开：`now` 是可推进的模拟时间，`realStartedAt` 是墙钟。
 * 本版本不做 at / every 这类调度抽象 —— 先用普通循环推进时间。
 */

const clone = (value) => (value === undefined ? value : structuredClone(value));

export function createWorld({ startedAt = 0, state = null, label = null } = {}) {
  const world = {
    label,
    now: Number(startedAt) || 0,
    realStartedAt: Date.now(),
    state: clone(state ?? {}),
    observations: [],
    actions: [],

    /** 推进虚拟时间（毫秒），返回推进后的时刻 */
    advance(ms) {
      world.now += Math.max(0, Number(ms) || 0);
      return world.now;
    },

    /** 传感器读数：记一条观察，返回原样 payload（工具可据此组装返回体） */
    observe(payload = {}) {
      const entry = { virtualTime: world.now, realTime: new Date().toISOString(), ...payload };
      world.observations.push(entry);
      return payload;
    },

    /** 执行器效果：记一条动作（真实状态的变化由实验脚本负责，harness 不解释） */
    apply(effect = {}) {
      const entry = { virtualTime: world.now, realTime: new Date().toISOString(), ...effect };
      world.actions.push(entry);
      return entry;
    },

    /** 可落盘的快照（不含函数） */
    dump() {
      return {
        label: world.label,
        now: world.now,
        state: clone(world.state),
        observations: clone(world.observations),
        actions: clone(world.actions),
      };
    },

    /** 从快照恢复（覆盖式） */
    restore(snapshotState = {}) {
      if (!snapshotState || typeof snapshotState !== 'object') return world;
      if (Number.isFinite(Number(snapshotState.now))) world.now = Number(snapshotState.now);
      if (snapshotState.state !== undefined) world.state = clone(snapshotState.state);
      world.observations = clone(snapshotState.observations ?? []);
      world.actions = clone(snapshotState.actions ?? []);
      if (snapshotState.label !== undefined) world.label = snapshotState.label;
      return world;
    },

    /** 人类可读的一行摘要 */
    summary() {
      return `virtual=${world.now}ms observations=${world.observations.length} actions=${world.actions.length}`;
    },
  };

  return world;
}

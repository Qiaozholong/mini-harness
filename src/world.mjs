/**
 * 世界（World）：给「长期任务 / 环境模拟」提供一个每-harness 实例共享的对象。
 *
 * 三件事分开记，避免把「读数」「动作」「状态」混成一个数：
 *   observations —— 传感器读数（工具观察到了什么）
 *   actions      —— 执行器效果（工具让世界发生了什么）
 *   state        —— 外部实验脚本自己约定的真实状态
 *
 * 虚拟时钟与真实耗时分开：`now` 是可推进的模拟时间，`realStartedAt` 是墙钟。
 *
 * 定时：`every('30m', fn)` / `at(虚拟时刻, fn)`，由 `advance()` 在跨越触发点时按顺序执行。
 * 刻意不做 cron 表达式、依赖图、异步任务 —— 回调必须是同步函数，跨时段的逻辑写在实验脚本里。
 */

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

const clone = (value) => (value === undefined ? value : structuredClone(value));

/** 把 '90s' / '30m' / '2h' / '1d' / 数字（毫秒） 解析成毫秒 */
export function parseDuration(input) {
  if (typeof input === 'number' && Number.isFinite(input)) return Math.max(0, Math.floor(input));
  const match = DURATION_RE.exec(String(input ?? '').trim());
  if (!match) throw new Error(`看不懂的时长：${String(input)}（支持 90s / 30m / 2h / 1d 或毫秒数）`);
  return Math.max(0, Math.floor(Number(match[1]) * UNIT_MS[match[2].toLowerCase()]));
}

export function createWorld({ startedAt = 0, state = null, label = null } = {}) {
  const timers = [];
  let timerSeq = 0;

  const world = {
    label,
    now: Number(startedAt) || 0,
    realStartedAt: Date.now(),
    state: clone(state ?? {}),
    observations: [],
    actions: [],
    timerRuns: [],

    /** 注册一个周期任务；返回句柄可 cancel()。interval 支持 '30m' 这类写法 */
    every(interval, fn, { label: taskLabel = null } = {}) {
      const step = parseDuration(interval);
      if (step <= 0) throw new Error('every 的间隔必须大于 0');
      if (typeof fn !== 'function') throw new Error('every 需要一个函数');
      const timer = { id: `t${(timerSeq += 1)}`, at: world.now + step, every: step, fn, label: taskLabel ?? `every ${interval}`, runs: 0 };
      timers.push(timer);
      return { id: timer.id, cancel: () => cancel(timer.id) };
    },

    /** 注册一个一次性任务；time 是虚拟时刻（毫秒）或相对 now 的时长字符串 */
    at(time, fn, { label: taskLabel = null } = {}) {
      const target = typeof time === 'string' ? world.now + parseDuration(time) : Number(time);
      if (!Number.isFinite(target)) throw new Error(`at 的时间无效：${String(time)}`);
      if (typeof fn !== 'function') throw new Error('at 需要一个函数');
      const timer = { id: `t${(timerSeq += 1)}`, at: target, every: null, fn, label: taskLabel ?? `at ${target}`, runs: 0 };
      timers.push(timer);
      return { id: timer.id, cancel: () => cancel(timer.id) };
    },

    /** 取消一个定时器 */
    cancel(id) {
      return cancel(id);
    },

    /** 推进虚拟时间；跨越触发点的任务按时间顺序执行 */
    advance(ms) {
      const delta = Math.max(0, Number(ms) || 0);
      const target = world.now + delta;

      // 逐个触发：每次找最早到期的任务，把时钟移到它的触发点，执行，再继续
      for (let guard = 0; guard < 100_000; guard += 1) {
        const due = timers
          .filter((timer) => timer.at <= target)
          .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))[0];
        if (!due) break;

        world.now = due.at;
        due.runs += 1;
        const record = { id: due.id, label: due.label, at: due.at, run: due.runs };
        world.timerRuns.push(record);
        world.actions.push({ virtualTime: due.at, realTime: new Date().toISOString(), kind: 'timer', label: due.label, run: due.runs });

        try {
          due.fn({ now: due.at, world, timer: { id: due.id, label: due.label, run: due.runs } });
        } catch (err) {
          record.error = String(err?.message ?? err);
        }

        if (due.every) due.at += due.every;
        else timers.splice(timers.indexOf(due), 1);
      }

      world.now = target;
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

    /** 当前已注册的定时器（只读快照） */
    timers() {
      return timers.map((timer) => ({ id: timer.id, at: timer.at, every: timer.every, label: timer.label, runs: timer.runs }));
    },

    /** 可落盘的快照（定时器只留描述，不含函数） */
    dump() {
      return {
        label: world.label,
        now: world.now,
        state: clone(world.state),
        observations: clone(world.observations),
        actions: clone(world.actions),
        timerRuns: clone(world.timerRuns),
        timers: timers.map((timer) => ({ id: timer.id, at: timer.at, every: timer.every, label: timer.label, runs: timer.runs })),
      };
    },

    /** 从快照恢复；定时器的回调函数无法恢复，需要重新注册（会记进 NOT_RESTORABLE） */
    restore(snapshotState = {}) {
      if (!snapshotState || typeof snapshotState !== 'object') return world;
      if (Number.isFinite(Number(snapshotState.now))) world.now = Number(snapshotState.now);
      if (snapshotState.state !== undefined) world.state = clone(snapshotState.state);
      world.observations = clone(snapshotState.observations ?? []);
      world.actions = clone(snapshotState.actions ?? []);
      world.timerRuns = clone(snapshotState.timerRuns ?? []);
      if (snapshotState.label !== undefined) world.label = snapshotState.label;
      return world;
    },

    /** 人类可读的一行摘要 */
    summary() {
      return `virtual=${world.now}ms observations=${world.observations.length} actions=${world.actions.length} timers=${timers.length}`;
    },
  };

  function cancel(id) {
    const index = timers.findIndex((timer) => timer.id === id);
    if (index === -1) return false;
    timers.splice(index, 1);
    return true;
  }

  return world;
}

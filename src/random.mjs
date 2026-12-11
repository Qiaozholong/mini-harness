/**
 * 可播种随机源（mulberry32）。
 *
 * 用途：让延迟抽样、失败注入、假模型的抽样策略都可复现 —— 同一 seed 跑两遍结果一致。
 * 未指定 seed 时随机取一个，但**会记录到轨迹里**，所以任何一次运行事后都能重放。
 */
export function normalizeSeed(seed) {
  const num = Number(seed);
  if (Number.isFinite(num)) return Math.floor(Math.abs(num)) >>> 0;
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

export function createRng(seed) {
  const initial = normalizeSeed(seed);
  let state = initial;

  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const rng = {
    seed: initial,
    next,

    /** 导出内部状态（快照用）：只有 seed + 当前 state，能精确复现下一次抽样 */
    getState() {
      return { seed: initial, state };
    },

    /** 恢复内部状态（快照用） */
    setState(saved) {
      const restored = Number(saved?.state ?? saved?.seed);
      state = Number.isFinite(restored) ? restored | 0 : initial;
    },

    /** [min, max] 闭区间整数 */
    int(min, max) {
      const low = Math.ceil(Number(min) || 0);
      const high = Math.floor(Number(max) || low);
      if (high <= low) return low;
      return low + Math.floor(next() * (high - low + 1));
    },

    /** [min, max) 浮点 */
    range(min, max) {
      return min + next() * (max - min);
    },

    /** 概率命中 */
    chance(probability) {
      return next() < Number(probability);
    },

    pick(items) {
      if (!Array.isArray(items) || items.length === 0) return undefined;
      return items[Math.floor(next() * items.length)];
    },

    /** 派生一条独立子流，避免两组共用同一序列 */
    fork(tag = '') {
      const text = String(tag);
      let hash = 2166136261 ^ initial;
      for (let i = 0; i < text.length; i += 1) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      return createRng(hash >>> 0);
    },
  };

  return rng;
}

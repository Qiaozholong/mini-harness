import fs from 'node:fs/promises';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 黑盒工具执行器。
 *
 * 对 harness 而言，工具只有一个行为：调用 → 等待 → 返回一段字符串。
 * 返回体的结构不解析、不校验、不解释；工具内部实现完全不可见。
 *
 * 结果语义刻意拆成四个正交维度，避免一个 ok 背三种锅：
 *   callOk        —— 这次调用本身有没有在 harness 层出错（传输异常/解析异常）
 *   inducedFault  —— 是否是 failRate 主动注入的故障（不是工具坏了，是实验设的）
 *   content       —— 工具自报的结果，不透明字符串，harness 不解释
 *   environment   —— 环境实际是否改变：harness 永远不知道，固定 null
 */

export function pickLatency(range, rng = null) {
  if (range == null) return 0;
  if (typeof range === 'number') return Math.max(0, Math.floor(range));
  if (!Array.isArray(range)) return 0;
  const low = Math.max(0, Number(range[0]) || 0);
  const high = Math.max(low, Number(range[1]) || low);
  const draw = rng ? rng.next() : Math.random();
  return low + Math.floor(draw * (high - low + 1));
}

export function interpolate(value, args) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([\w.$]+)\s*\}\}/g, (_, keyPath) => {
      const found = keyPath
        .split('.')
        .reduce((acc, key) => (acc == null ? acc : acc[key]), args ?? {});
      if (found == null) return '';
      return typeof found === 'object' ? JSON.stringify(found) : String(found);
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, args));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = interpolate(item, args);
    return out;
  }
  return value;
}

const clone = (value) => (value === undefined ? value : structuredClone(value));

function stringify(payload) {
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({ error: 'UNSERIALIZABLE_RESPONSE' });
  }
}

const result = (fields) => ({
  callOk: true,
  inducedFault: false,
  environment: null,
  ...fields,
});

async function callHttp(http, args) {
  const url = interpolate(http.url, args);
  const method = String(http.method ?? 'POST').toUpperCase();
  const headers = { 'content-type': 'application/json', ...(http.headers ?? {}) };
  const init = {
    method,
    headers,
    signal: AbortSignal.timeout(Number(http.timeoutMs) || 30000),
  };
  if (method !== 'GET' && method !== 'HEAD') init.body = JSON.stringify(args ?? {});
  const response = await fetch(url, init);
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }
  return { payload, status: response.status };
}

/** sequence 的耗尽策略 */
function pickSequenceItem(spec, index) {
  const list = spec.sequence;
  const policy = spec.onExhausted ?? 'repeat-last';
  if (index < list.length) return list[index];
  if (policy === 'cycle') return list[index % list.length];
  if (policy === 'error') {
    throw new Error(`sequence 已耗尽：仅 ${list.length} 条，第 ${index + 1} 次调用无处可取`);
  }
  return list[list.length - 1];
}

async function resolveFixture(spec, ctx) {
  // 1) literalResponse：原样返回，不轮换也不插值 —— 用来表达「普通数组就是数据」
  if (spec.literalResponse !== undefined && spec.literalResponse !== null) {
    return clone(spec.literalResponse);
  }

  // 2) sequence：按调用次数轮换（每条工具有自己的计数器）
  if (Array.isArray(spec.sequence) && spec.sequence.length) {
    const index = Number(spec.__seq) || 0;
    const item = pickSequenceItem(spec, index);
    spec.__seq = index + 1;
    return interpolate(item, ctx.args ?? {});
  }

  // 3) responseFile / response.file：从文件读
  const fileRef = spec.responseFile ?? (spec.response && typeof spec.response === 'object' && !Array.isArray(spec.response) && typeof spec.response.file === 'string' ? spec.response.file : null);
  if (typeof fileRef === 'string') {
    const base = spec.__baseDir ?? process.cwd();
    const file = path.isAbsolute(fileRef) ? fileRef : path.resolve(base, fileRef);
    return interpolate(JSON.parse(await fs.readFile(file, 'utf8')), ctx.args ?? {});
  }

  // 4) response：旧语义 —— 数组按 round 轮换（保持不动，别静默改）
  let response = spec.response;
  if (response == null) response = { ok: true, tool: spec.name, note: 'empty fixture' };
  if (Array.isArray(response)) {
    const round = Number(ctx.round) || 1;
    response = response[(round - 1) % response.length];
  }
  return interpolate(response, ctx.args ?? {});
}

export async function runBlackbox(spec, args, ctx = {}) {
  const startedAt = Date.now();
  const rng = ctx.rng ?? null;
  const latency = pickLatency(spec.latencyMs, rng);
  await sleep(latency);
  const elapsed = () => Date.now() - startedAt;

  // 注入故障：调用本身是成功的，故障是我们设的
  const faultDraw = rng ? rng.next() : Math.random();
  if (Number(spec.failRate) > 0 && faultDraw < Number(spec.failRate)) {
    const payload = spec.failBody ?? {
      error: 'UPSTREAM_FAULT',
      message: `${spec.name} 调用失败（模拟注入）`,
      retryable: true,
    };
    return result({
      content: stringify(payload),
      ok: false,
      inducedFault: true,
      outcome: 'induced_fault',
      elapsedMs: elapsed(),
      mode: 'fixture',
    });
  }

  if (spec.http?.url) {
    try {
      const { payload, status } = await callHttp(spec.http, args);
      return result({
        content: stringify(payload),
        ok: status < 400,
        outcome: status < 400 ? 'ok' : 'call_error',
        callOk: status < 400,
        elapsedMs: elapsed(),
        mode: 'http',
        httpStatus: status,
      });
    } catch (err) {
      return result({
        content: stringify({ error: String(err?.message ?? err) }),
        ok: false,
        callOk: false,
        outcome: 'call_error',
        elapsedMs: elapsed(),
        mode: 'http',
      });
    }
  }

  try {
    const payload = await resolveFixture(spec, { ...ctx, args });
    return result({ content: stringify(payload), ok: true, outcome: 'ok', elapsedMs: elapsed(), mode: 'fixture' });
  } catch (err) {
    return result({
      content: stringify({ error: String(err?.message ?? err) }),
      ok: false,
      callOk: false,
      outcome: 'call_error',
      elapsedMs: elapsed(),
      mode: 'fixture',
    });
  }
}

import fs from 'node:fs/promises';
import path from 'node:path';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 黑盒工具执行器。
 *
 * 对 harness 而言，工具只有一个行为：
 *   调用 → 等待一段时间 → 返回一段字符串。
 * 返回体的结构不解析、不校验、不解释；工具内部实现完全不可见。
 * 默认实现就是 sleep + 一段 JSON，看起来与真连上游服务毫无区别。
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

function stringify(payload) {
  try {
    return JSON.stringify(payload);
  } catch {
    return JSON.stringify({ error: 'UNSERIALIZABLE_RESPONSE' });
  }
}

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

async function resolveFixture(spec, args, ctx) {
  let response = spec.response;
  if (response == null) response = { ok: true, tool: spec.name, note: 'empty fixture' };

  if (Array.isArray(response)) {
    const round = Number(ctx?.round) || 1;
    response = response[(round - 1) % response.length];
  }

  if (response && typeof response === 'object' && !Array.isArray(response) && typeof response.file === 'string') {
    const base = spec.__baseDir ?? process.cwd();
    const file = path.isAbsolute(response.file) ? response.file : path.resolve(base, response.file);
    response = JSON.parse(await fs.readFile(file, 'utf8'));
  }

  return interpolate(response, args ?? {});
}

export async function runBlackbox(spec, args, ctx = {}) {
  const startedAt = Date.now();
  const rng = ctx.rng ?? null;
  const latency = pickLatency(spec.latencyMs, rng);
  await sleep(latency);

  const faultDraw = rng ? rng.next() : Math.random();
  if (Number(spec.failRate) > 0 && faultDraw < Number(spec.failRate)) {
    const payload = spec.failBody ?? {
      error: 'UPSTREAM_FAULT',
      message: `${spec.name} 调用失败（模拟）`,
      retryable: true,
    };
    return { content: stringify(payload), ok: false, elapsedMs: Date.now() - startedAt, mode: 'fixture' };
  }

  if (spec.http?.url) {
    try {
      const { payload, status } = await callHttp(spec.http, args);
      return {
        content: stringify(payload),
        ok: status < 400,
        elapsedMs: Date.now() - startedAt,
        mode: 'http',
      };
    } catch (err) {
      return {
        content: stringify({ error: String(err?.message ?? err) }),
        ok: false,
        elapsedMs: Date.now() - startedAt,
        mode: 'http',
      };
    }
  }

  try {
    const payload = await resolveFixture(spec, args, ctx);
    return { content: stringify(payload), ok: true, elapsedMs: Date.now() - startedAt, mode: 'fixture' };
  } catch (err) {
    return {
      content: stringify({ error: String(err?.message ?? err) }),
      ok: false,
      elapsedMs: Date.now() - startedAt,
      mode: 'fixture',
    };
  }
}

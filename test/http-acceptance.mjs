/**
 * 「真连」验收：声明式工具的 http 分支（真的发 HTTP 请求）。
 *
 *   node test/http-acceptance.mjs
 *
 * 全程在本机起一个 node:http 服务当上游，不访问外网、不需要 key。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Trace } from '../src/trace.mjs';
import { ToolRegistry } from '../src/tools/registry.mjs';

const results = [];
async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const seen = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, body });

    if (req.url.startsWith('/echo')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, url: req.url, received: body ? JSON.parse(body) : null }));
      return;
    }
    if (req.url.startsWith('/plain')) {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('不是 JSON 的纯文本响应');
      return;
    }
    if (req.url.startsWith('/boom')) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'upstream_failed', detail: '故意 500' }));
      return;
    }
    if (req.url.startsWith('/slow')) {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ late: true }));
      }, 1500);
      return;
    }
    res.writeHead(404).end('no route');
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const origin = `http://127.0.0.1:${port}`;

const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-http-'));
const toolsDir = path.join(base, 'tools');
await fs.mkdir(toolsDir, { recursive: true });

// 找一个大概率没人监听的端口，用来验证「连不上」
const closedPort = port === 59321 ? 59322 : 59321;

const specs = {
  'echo_http.json': {
    name: 'echo_http',
    description: '把入参发到本地 echo 上游',
    parameters: { type: 'object', properties: { sku: { type: 'string' } } },
    http: { url: `${origin}/echo?wh={{warehouse}}`, method: 'POST', headers: { 'x-tenant': 'lab' } },
  },
  'plain_http.json': {
    name: 'plain_http',
    description: '上游返回非 JSON',
    parameters: { type: 'object', properties: {} },
    http: { url: `${origin}/plain`, method: 'GET' },
  },
  'boom_http.json': {
    name: 'boom_http',
    description: '上游返回 500',
    parameters: { type: 'object', properties: {} },
    http: { url: `${origin}/boom`, method: 'POST' },
  },
  'slow_http.json': {
    name: 'slow_http',
    description: '上游很慢，客户端超时',
    parameters: { type: 'object', properties: {} },
    http: { url: `${origin}/slow`, method: 'POST', timeoutMs: 200 },
  },
  'dead_http.json': {
    name: 'dead_http',
    description: '端口不通',
    parameters: { type: 'object', properties: {} },
    http: { url: `http://127.0.0.1:${closedPort}/nothing`, method: 'POST', timeoutMs: 800 },
  },
};

for (const [file, spec] of Object.entries(specs)) {
  await fs.writeFile(path.join(toolsDir, file), `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
}

const trace = new Trace({ dir: path.join(base, 'logs'), runId: 'http-test', silent: true, echo: { log() {} } });
await trace.init();
const memory = { size: 0, list: () => [], search: () => [], add: async () => null };
const kb = { size: 0, files: [], indexSummary: () => '', search: async () => [], read: async () => ({}) };
const registry = new ToolRegistry({ cfg: { paths: { tools: toolsDir } }, memory, kb, trace });
await registry.load();

try {
  // ---------- ① 200 + JSON ----------
  await check('① 200 JSON：outcome=ok，content 是解析后的对象', async () => {
    const res = await registry.call('echo_http', { sku: 'SKU-1', warehouse: 'W3' }, { round: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.callOk, true);
    assert.equal(res.outcome, 'ok');
    assert.equal(res.mode, 'http');
    assert.equal(res.httpStatus, 200);
    const payload = JSON.parse(res.content);
    assert.equal(payload.method, 'POST');
    return `mode=${res.mode} status=${res.httpStatus} 耗时 ${res.elapsedMs}ms`;
  });

  // ---------- ② URL 插值真的到了线上 ----------
  await check('② URL 里的 {{参数}} 在真实请求中生效', async () => {
    const hit = seen.find((item) => item.url.startsWith('/echo'));
    assert.ok(hit, '上游没收到请求');
    assert.equal(hit.url, '/echo?wh=W3');
    return `上游看到的 URL = ${hit.url}`;
  });

  // ---------- ③ 入参作为 JSON body 发出 ----------
  await check('③ 非 GET 把 args 当 JSON body 发', async () => {
    const hit = seen.find((item) => item.url.startsWith('/echo'));
    assert.deepEqual(JSON.parse(hit.body), { sku: 'SKU-1', warehouse: 'W3' });
    return `上游收到的 body = ${hit.body}`;
  });

  // ---------- ④ 5xx 归为 call_error，不当成功 ----------
  await check('④ 500：callOk=false / outcome=call_error / httpStatus 可见', async () => {
    const res = await registry.call('boom_http', {}, { round: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.callOk, false);
    assert.equal(res.outcome, 'call_error');
    assert.equal(res.httpStatus, 500);
    assert.equal(res.inducedFault, false, '上游返回 500 不算注入故障');
    assert.equal(JSON.parse(res.content).error, 'upstream_failed');
    return '500 计入 call_error，内容原样保留';
  });

  // ---------- ⑤ 超时被捕获，不把异常抛穿 ----------
  await check('⑤ 超时：call_error 且不抛异常', async () => {
    const res = await registry.call('slow_http', {}, { round: 1 });
    assert.equal(res.callOk, false);
    assert.equal(res.outcome, 'call_error');
    const message = JSON.parse(res.content).error;
    assert.ok(/abort|timeout/i.test(message), `错误信息不对：${message}`);
    return `捕获到：${message.slice(0, 60)}`;
  });

  // ---------- ⑥ 连接被拒也被捕获 ----------
  await check('⑥ 端口不通：call_error', async () => {
    const res = await registry.call('dead_http', {}, { round: 1 });
    assert.equal(res.callOk, false);
    assert.equal(res.outcome, 'call_error');
    assert.ok(res.elapsedMs >= 0);
    return `错误：${JSON.parse(res.content).error.slice(0, 50)}`;
  });

  // ---------- ⑦ 非 JSON 响应按原文保留（注意：回灌时会被 JSON 编码） ----------
  await check('⑦ 上游返回纯文本：原文保留，回灌时 JSON 编码', async () => {
    const res = await registry.call('plain_http', {}, { round: 1 });
    assert.equal(res.ok, true);
    // content 永远是可 JSON.parse 的字符串，所以纯文本会被加引号包一层
    assert.equal(JSON.parse(res.content), '不是 JSON 的纯文本响应');
    return 'text/plain 未被误判为失败，内容可无损还原';
  });
} finally {
  const failures = results.filter((item) => !item.ok).length;
  console.log('');
  for (const item of results) {
    console.log(`[${item.ok ? 'PASS' : 'FAIL'}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
  }
  console.log('');
  console.log(`合计 ${results.length} 项，通过 ${results.length - failures} 项，失败 ${failures} 项`);
  server.close();
  await trace.flush();
  await fs.rm(base, { recursive: true, force: true }).catch(() => {});
  process.exitCode = failures === 0 ? 0 : 1;
}

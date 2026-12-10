import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AgentSession } from '../src/agent.mjs';
import { PROJECT_ROOT, loadConfig } from '../src/config.mjs';
import { KnowledgeBase } from '../src/kb.mjs';
import { createLlm } from '../src/llm.mjs';
import { MemoryStore } from '../src/memory.mjs';
import { Trace } from '../src/trace.mjs';
import { ToolRegistry } from '../src/tools/registry.mjs';
import { createHarness } from '../src/sdk.mjs';

/**
 * 端到端自测：用假模型（注入 transport）跑真循环，不消耗任何 API 额度。
 * 覆盖：多轮工具循环 / 黑盒延迟与占位替换 / 记忆写读 / 知识库检索 /
 *      坏参数不中断 / 运行期注册工具 / 失败注入 / 轨迹落盘 / 跨 run 历史。
 */

const results = [];

async function check(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail ?? '' });
  } catch (err) {
    results.push({ name, ok: false, detail: String(err?.message ?? err) });
  }
}

const toolCall = (id, name, args) => ({
  id,
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});

// 假模型的固定剧本：4 轮，第 3 轮故意给坏参数
const script = [
  () => ({
    message: {
      role: 'assistant',
      content: '',
      reasoning_content: '第 1 轮思考：先查订单状态，同时把偏好记下来。',
      tool_calls: [
        toolCall('call_order', 'order_query', { orderId: 'A1001' }),
        toolCall('call_mem_write', 'memory_write', {
          text: '用户偏好在凌晨做订单对账，白天不看告警邮件',
          tags: ['pref', 'ops'],
        }),
      ],
    },
    finishReason: 'tool_calls',
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  }),
  () => ({
    message: {
      role: 'assistant',
      content: '',
      reasoning_content: '第 2 轮思考：记忆与知识库都要检索一遍。',
      tool_calls: [
        toolCall('call_mem_search', 'memory_search', { query: '订单对账' }),
        toolCall('call_kb', 'kb_search', { query: '回滚' }),
      ],
    },
    finishReason: 'tool_calls',
    usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
  }),
  () => ({
    message: {
      role: 'assistant',
      content: '',
      tool_calls: [toolCall('call_bad_args', 'order_query', '{"orderId": ')],
    },
    finishReason: 'tool_calls',
  }),
  () => ({
    message: {
      role: 'assistant',
      content: '订单 A1001 已查询，偏好已写入记忆，回滚预案也已检索到。',
    },
    finishReason: 'stop',
  }),
];

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'mini-harness-selftest-'));
let failures = 0;

try {
  // ---- 临时工作区：复制示例工具与知识库，避免污染仓库 ----
  await fs.mkdir(path.join(tmpRoot, 'tools'), { recursive: true });
  await fs.mkdir(path.join(tmpRoot, 'kb'), { recursive: true });
  await fs.mkdir(path.join(tmpRoot, 'memory'), { recursive: true });
  for (const name of ['order_query.json', 'weather_lookup.mjs']) {
    await fs.copyFile(path.join(PROJECT_ROOT, 'tools', name), path.join(tmpRoot, 'tools', name));
  }
  await fs.copyFile(
    path.join(PROJECT_ROOT, 'kb', 'sample.md'),
    path.join(tmpRoot, 'kb', 'sample.md'),
  );

  const cfg = loadConfig({ root: tmpRoot, maxRounds: 6, memoryTopK: 5 });
  const trace = new Trace({
    dir: cfg.paths.logs,
    runId: 'selftest-run',
    silent: true,
    echo: { log() {} },
  });
  await trace.init();

  const memory = await new MemoryStore({ dir: cfg.paths.memory }).load();
  const kb = await new KnowledgeBase({ dir: cfg.paths.kb }).index();
  const registry = new ToolRegistry({ cfg, memory, kb, trace });
  await registry.load();

  const requests = [];
  const llm = createLlm({
    ...cfg,
    model: 'fake-model',
    transport: async (request) => {
      requests.push(request);
      const step = script[Math.min(requests.length - 1, script.length - 1)];
      return step();
    },
  });

  const session = new AgentSession({ cfg, llm, registry, memory, kb, trace, silent: true });
  const answer = await session.run('查一下订单 A1001，并记住我的作息偏好');
  await trace.flush();

  const logText = await fs.readFile(trace.file, 'utf8');
  const events = logText
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
  const toolEvents = events.filter((event) => event.type === 'tool_result');

  // ---- 1. 多轮循环真的跑满了 4 轮 ----
  await check('多轮循环：4 轮后收束', () => {
    assert.equal(session.lastRun.status, 'done');
    assert.equal(session.lastRun.rounds, 4);
    assert.equal(requests.length, 4);
    assert.ok(answer.includes('回滚预案'));
    return `rounds=${session.lastRun.rounds} status=${session.lastRun.status}`;
  });

  // ---- 2. 暴露给模型的工具只有 name/description/parameters ----
  await check('黑盒不外泄：工具定义无实现细节', () => {
    const exposed = registry.list().find((tool) => tool.function.name === 'order_query');
    assert.ok(exposed, 'order_query 未暴露');
    assert.deepEqual(Object.keys(exposed.function).sort(), ['description', 'name', 'parameters']);
    assert.equal(exposed.function.parameters.required[0], 'orderId');
    const leaks = ['latencyMs', 'response', 'failRate', 'http'];
    for (const key of leaks) assert.equal(key in exposed.function, false, `${key} 泄漏了`);
    assert.equal(requests[0].tools.length, 9);
    return `9 个工具，字段仅 3 个`;
  });

  // ---- 3. 黑盒返回体 + {{参数}} 占位替换 + 真实等待 ----
  await check('黑盒工具：占位替换 + 模拟耗时', () => {
    const message = session.history.find((item) => item.tool_call_id === 'call_order');
    assert.ok(message, '缺少 order_query 的工具结果');
    const payload = JSON.parse(message.content);
    assert.equal(payload.code, 0);
    assert.equal(payload.data.orderId, 'A1001');
    assert.equal(payload.data.status, 'SHIPPED');

    const event = toolEvents.find(
      (item) => item.tool === 'order_query' && item.parse_error === null && item.args?.orderId === 'A1001',
    );
    assert.ok(event.elapsed_ms >= 300, `耗时 ${event.elapsed_ms}ms 小于 latencyMs 下限 300`);
    assert.equal(event.kind, 'blackbox');
    return `${event.elapsed_ms}ms，orderId=A1001 已回填`;
  });

  // ---- 4. 记忆写入 + 关键字召回 ----
  await check('记忆：写入落盘并可召回', async () => {
    assert.equal(memory.size, 1);
    const raw = await fs.readFile(path.join(tmpRoot, 'memory', 'facts.jsonl'), 'utf8');
    assert.ok(raw.includes('订单对账'));
    const hits = memory.search('订单对账');
    assert.ok(hits.length >= 1);
    const toolMessage = JSON.parse(
      session.history.find((item) => item.tool_call_id === 'call_mem_search').content,
    );
    assert.ok(toolMessage.hits.length >= 1);
    return `facts.jsonl 1 行，召回 ${toolMessage.hits.length} 条`;
  });

  // ---- 5. 知识库检索带行号 ----
  await check('知识库：检索命中 sample.md', () => {
    const payload = JSON.parse(
      session.history.find((item) => item.tool_call_id === 'call_kb').content,
    );
    assert.ok(payload.hits.length >= 1);
    assert.equal(payload.hits.every((hit) => hit.path === 'sample.md'), true);
    assert.ok(payload.hits.some((hit) => hit.text.includes('回滚')));
    assert.ok(payload.hits.every((hit) => Number.isInteger(hit.line) && hit.line > 0));
    return `${payload.hits.length} 处命中，首条 line=${payload.hits[0].line}`;
  });

  // ---- 6. 坏参数不中断循环 ----
  await check('异常口子：坏参数只当结果回灌', () => {
    const payload = JSON.parse(
      session.history.find((item) => item.tool_call_id === 'call_bad_args').content,
    );
    assert.equal(payload.error, 'INVALID_ARGUMENTS');
    assert.equal(session.lastRun.status, 'done', '坏参数把循环打断了');
    assert.equal(toolEvents.length, 5);
    return 'INVALID_ARGUMENTS 已回灌，循环继续';
  });

  // ---- 7. 轨迹落盘完整 ----
  await check('轨迹：logs/runId.jsonl 完整', () => {
    assert.ok(events.some((event) => event.type === 'run_start'));
    const ended = events.filter((event) => event.type === 'run_end');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].status, 'done');
    assert.equal(events.filter((event) => event.type === 'assistant').length, 4);
    return `${events.length} 条事件`;
  });

  // ---- 8. 运行期注册新工具并立即可用 ----
  await check('tool_create：运行期注册 + 立即调用', async () => {
    const created = await registry.call('tool_create', {
      name: 'crm_contact_lookup',
      description: '按手机号查询 CRM 联系人画像与所属销售',
      parameters: {
        type: 'object',
        properties: { phone: { type: 'string' } },
        required: ['phone'],
      },
      latencyMs: [30, 60],
      response: { code: 0, data: { phone: '{{phone}}', level: 'VIP', owner: '张三' } },
    });
    const createdPayload = JSON.parse(created.content);
    assert.equal(createdPayload.ok, true, created.content);
    assert.ok(registry.names().includes('crm_contact_lookup'));

    const stat = await fs.stat(path.join(tmpRoot, 'tools', 'crm_contact_lookup.json'));
    assert.ok(stat.size > 0);

    const invoked = await registry.call('crm_contact_lookup', { phone: '13800000000' }, { round: 1 });
    assert.equal(JSON.parse(invoked.content).data.phone, '13800000000');
    return '已落盘 tools/crm_contact_lookup.json 并回填参数';
  });

  // ---- 9. 失败注入同样只当不透明结果 ----
  await check('失败注入：failRate=1 不抛错', async () => {
    await registry.registerFromSpec({
      name: 'flaky_billing',
      description: '查询账单明细（本例固定失败）',
      latencyMs: [10, 20],
      failRate: 1,
      response: { ok: true, note: '正常分支，本不该出现' },
    });
    const result = await registry.call('flaky_billing', {}, { round: 1 });
    assert.equal(result.ok, false);
    const payload = JSON.parse(result.content);
    assert.equal(payload.error, 'UPSTREAM_FAULT');
    return 'UPSTREAM_FAULT 原样回灌';
  });

  // ---- 10. 未知工具不抛错 ----
  await check('未知工具：回灌 UNKNOWN_TOOL', async () => {
    const result = await registry.call('nope_tool', {});
    assert.equal(result.kind, 'unknown');
    assert.equal(JSON.parse(result.content).error, 'UNKNOWN_TOOL');
    return 'UNKNOWN_TOOL 原样回灌';
  });

  // ---- 11. 出口指标：工具使用次数（单次 run 增量） ----
  await check('出口指标：工具使用次数聚合', () => {
    const run = session.lastRun;
    const table = Object.fromEntries(run.toolStats.map((item) => [item.tool, item]));
    assert.equal(run.toolCallCount, 5);
    assert.equal(table.order_query.calls, 2);
    assert.equal(table.order_query.ok, 1);
    assert.equal(table.order_query.fail, 1, '坏参数那次没记成失败');
    assert.equal(table.memory_write.calls, 1);
    assert.equal(table.memory_search.calls, 1);
    assert.equal(table.kb_search.calls, 1);
    assert.ok(table.order_query.avgMs >= 150, `平均耗时 ${table.order_query.avgMs}ms 偏低`);
    assert.equal(run.llmCalls, 4);
    return `5 次调用 / ${run.toolStats.length} 个工具，order_query 平均 ${table.order_query.avgMs}ms`;
  });

  // ---- 12. 出口指标：思维链 / 模型输出 / token ----
  await check('出口指标：思维链 + 模型输出 + token', () => {
    const run = session.lastRun;
    assert.equal(run.thinking.length, 2, 'reasoning_content 没有逐轮记录');
    assert.equal(run.thinking[0].source, 'reasoning_content');
    assert.ok(run.thinking[0].text.includes('第 1 轮思考'));
    assert.equal(run.outputs.length, 1, '只该记录终局那段文字输出');
    assert.ok(run.outputs[0].content.includes('回滚预案'));
    assert.equal(run.decisions.length, 3, '三轮工具决策没记全');
    assert.equal(run.decisions[0].toolCalls.length, 2);
    assert.equal(run.usage.prompt, 220);
    assert.equal(run.usage.completion, 50);
    assert.equal(run.usage.total, 270);
    return `thinking=2 outputs=1 decisions=3 tokens=${run.usage.total}`;
  });

  // ---- 13. 跨 run 历史保留 + system prompt 重召回 ----
  await check('第二层多轮：跨 run 历史与记忆召回', async () => {
    const before = session.history.length;
    const second = await session.run('我刚才说的对账偏好是什么');
    assert.ok(session.history.length > before, '历史没有累积');
    assert.equal(requests.length, 5);
    assert.ok(second.length > 0);
    assert.ok(
      session.history[0].content.includes('订单对账'),
      'system prompt 未召回上一轮写入的记忆',
    );
    return `历史 ${before} → ${session.history.length} 条，system prompt 已含召回记忆`;
  });

  // ---- 14. reset 清历史但保留记忆 ----
  await check('reset：清历史、留记忆', () => {
    const memoryBefore = memory.size;
    session.reset();
    assert.equal(session.history.length, 1);
    assert.equal(session.history[0].role, 'system');
    assert.equal(memory.size, memoryBefore);
    return '历史归 1，记忆未丢';
  });

  // ---- 15. SDK：一次性装配 + 结构化出口 ----
  await check('SDK：createHarness 装配与结构化返回', async () => {
    const harness = await createHarness({
      root: tmpRoot,
      model: 'fake-model',
      transport: async () => ({
        message: {
          role: 'assistant',
          content: 'sdk 直接回答',
          reasoning_content: 'sdk 思考：不需要工具。',
        },
        finishReason: 'stop',
        usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
      }),
    });

    const result = await harness.run('sdk 冒烟');
    assert.equal(result.status, 'done');
    assert.equal(result.answer, 'sdk 直接回答');
    assert.equal(result.usage.total, 15);
    assert.equal(result.thinking[0].source, 'reasoning_content');
    assert.deepEqual(result.toolStats, []);
    assert.ok(harness.toolNames().includes('order_query'));
    assert.equal(harness.tools().every((tool) => !('latencyMs' in tool)), true);

    const exported = harness.export();
    assert.ok(exported.traceFile.includes('logs'));
    assert.equal(exported.stats.llmCalls, 1);
    assert.equal(exported.stats.usage.total, 15);

    await harness.close();
    return `${harness.toolNames().length} 个工具，tokens=${result.usage.total}`;
  });
} finally {
  failures = results.filter((item) => !item.ok).length;
  console.log('');
  for (const item of results) {
    const mark = item.ok ? 'PASS' : 'FAIL';
    console.log(`[${mark}] ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
  }
  console.log('');
  console.log(`合计 ${results.length} 项，通过 ${results.length - failures} 项，失败 ${failures} 项`);
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

process.exitCode = failures === 0 ? 0 : 1;

/**
 * 实验环境接入示例：不经过 CLI，直接 import 驱动。
 *
 *   node --env-file=.env examples/library-usage.mjs
 *   node --env-file=.env examples/library-usage.mjs "换成你自己的任务"
 *
 * 结构：createHarness 一次装配 → run 多次 → 每次 run 直接拿到出口指标。
 */
import { createHarness } from '../index.mjs';

const task = process.argv.slice(2).join(' ') || '查一下杭州天气，并把结论记进记忆';

const harness = await createHarness({ silent: true, runPrefix: 'exp' });

console.log(`任务：${task}`);
console.log(`工具：${harness.toolNames().join(', ')}`);
console.log('');

const result = await harness.run(task);

console.log(`状态：${result.status}   轮次：${result.rounds}   耗时：${result.durationMs}ms`);
console.log(`回答：${result.answer}`);
console.log('');
console.log('工具使用次数：');
if (!result.toolStats.length) console.log('  （本次未调用工具）');
for (const stat of result.toolStats) {
  console.log(
    `  ${stat.tool.padEnd(18)} ${String(stat.calls).padStart(2)} 次   ok ${stat.ok} / fail ${stat.fail}   平均 ${stat.avgMs}ms`,
  );
}
console.log('');
console.log(`tokens：${JSON.stringify(result.usage)}`);
console.log(
  `思维链：${result.thinking.length} 段（${result.thinking.map((item) => item.source).join(', ') || '无'}）`,
);
console.log(`模型输出：${result.outputs.length} 段`);
console.log(
  `决策序列：${result.decisions.map((item) => `r${item.round}:${item.toolCalls.map((call) => call.tool).join('+')}`).join(' -> ') || '（无工具调用）'}`,
);
console.log('');

const totals = harness.stats();
console.log(`整场累计：模型调用 ${totals.llmCalls} 次，工具调用 ${totals.toolCallCount} 次`);
console.log(`轨迹文件：${result.traceFile}`);

await harness.close();

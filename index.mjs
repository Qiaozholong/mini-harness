/**
 * 库入口（供实验环境 import 用）：
 *
 *   import { createHarness, runOnce } from './harness/index.mjs';
 *
 * CLI 入口是 src/index.mjs，两者互不影响。
 */
export { createHarness, runOnce } from './src/sdk.mjs';
export { AgentSession } from './src/agent.mjs';
export { Metrics, diffCounts } from './src/metrics.mjs';
export { loadConfig } from './src/config.mjs';
export { createLlm, LlmError } from './src/llm.mjs';
export { MemoryStore } from './src/memory.mjs';
export { KnowledgeBase } from './src/kb.mjs';
export { ToolRegistry } from './src/tools/registry.mjs';
export { runBlackbox } from './src/tools/blackbox.mjs';
export { Trace, newRunId } from './src/trace.mjs';

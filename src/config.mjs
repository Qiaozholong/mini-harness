import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function pickNumber(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * 配置来源优先级：函数入参 > 环境变量 > 默认值。
 * 所有路径都挂在 root 下，便于把整个 harness 拷到别处做实验。
 */
export function loadConfig(overrides = {}) {
  const root = overrides.root ? path.resolve(overrides.root) : PROJECT_ROOT;

  const cfg = {
    apiKey: process.env.DEEPSEEK_API_KEY ?? '',
    baseUrl: (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, ''),
    model: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
    temperature: pickNumber(process.env.TEMPERATURE, 0.3),
    maxRounds: pickNumber(process.env.MAX_ROUNDS, 8),
    maxModelCalls: pickNumber(process.env.MAX_MODEL_CALLS, null),
    memoryTopK: pickNumber(process.env.MEMORY_TOP_K, 5),
    requestTimeoutMs: pickNumber(process.env.REQUEST_TIMEOUT_MS, 120000),
    root,
    paths: {
      root,
      tools: path.join(root, 'tools'),
      kb: path.join(root, 'kb'),
      memory: path.join(root, 'memory'),
      logs: path.join(root, 'logs'),
      workspace: path.join(root, 'workspace'),
    },
  };

  if (Number.isFinite(overrides.maxRounds)) cfg.maxRounds = overrides.maxRounds;
  if (Number.isFinite(overrides.maxModelCalls)) cfg.maxModelCalls = overrides.maxModelCalls;
  if (Number.isFinite(overrides.temperature)) cfg.temperature = overrides.temperature;
  if (overrides.model) cfg.model = overrides.model;
  if (overrides.memoryTopK) cfg.memoryTopK = overrides.memoryTopK;
  if (overrides.root) cfg.root = root;
  if (overrides.paths) cfg.paths = { ...cfg.paths, ...overrides.paths };
  if (overrides.apiKey) cfg.apiKey = overrides.apiKey;

  return cfg;
}

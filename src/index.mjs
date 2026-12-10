import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { AgentSession } from './agent.mjs';
import { loadConfig } from './config.mjs';
import { KnowledgeBase } from './kb.mjs';
import { createLlm } from './llm.mjs';
import { MemoryStore } from './memory.mjs';
import { Metrics } from './metrics.mjs';
import { preview } from './text.mjs';
import { Trace, newRunId } from './trace.mjs';
import { ToolRegistry } from './tools/registry.mjs';

const HELP = `mini-harness —— 实验用多轮 agent harness

用法：
  node src/index.mjs "<任务>"            单次多轮任务
  node src/index.mjs --repl              交互模式（保留跨轮历史）
  npm start -- "<任务>"                  自动加载 .env

参数：
  --task "<任务>"        等价于位置参数
  --repl                 强制交互模式
  --json                 只输出本次 run 的结构化结果（含出口指标），适合脚本调用
  --max-rounds <n>       覆盖 MAX_ROUNDS
  --max-model-calls <n>  覆盖 MAX_MODEL_CALLS（整场实验的模型调用总预算）
  --model <name>         覆盖 DEEPSEEK_MODEL
  --root <dir>           指定项目根目录（默认本仓库）
  --silent               不打印过程，只输出结果
  -h, --help             显示本帮助

交互模式下：
  /help     命令列表        /reset    清空对话历史（保留记忆）
  /tools    工具清单        /memory   查看最近记忆
  /kb       知识库索引      /stats    整场实验累计指标
  /history  当前历史条数    /exit     退出`;

function parseArgs(argv) {
  const out = {
    task: null,
    repl: false,
    json: false,
    help: false,
    silent: false,
    maxRounds: null,
    maxModelCalls: null,
    root: null,
    model: null,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--repl') out.repl = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--silent') out.silent = true;
    else if (arg === '--task') out.task = argv[++i] ?? null;
    else if (arg === '--model') out.model = argv[++i] ?? null;
    else if (arg === '--root') out.root = argv[++i] ?? null;
    else if (arg === '--max-rounds') {
      const num = Number(argv[++i]);
      if (Number.isFinite(num) && num > 0) out.maxRounds = num;
    } else if (arg === '--max-model-calls') {
      const num = Number(argv[++i]);
      if (Number.isFinite(num) && num > 0) out.maxModelCalls = num;
    } else positional.push(arg);
  }

  if (!out.task && positional.length) out.task = positional.join(' ');
  return out;
}

/** 出口指标：工具使用次数 / token / 思维链 / 决策序列 */
function printRunReport(session, echo = console) {
  const run = session.lastRun;
  if (!run) return;

  const usage = run.usage ?? {};
  echo.log('');
  echo.log(
    `[出口] status=${run.status}  轮次=${run.rounds}  耗时=${run.durationMs}ms  模型调用=${run.llmCalls}`,
  );
  echo.log(
    `[出口] tokens 输入=${usage.prompt ?? 0} 输出=${usage.completion ?? 0} 合计=${usage.total ?? 0} 缓存命中=${usage.cached ?? 0}`,
  );
  echo.log(`[出口] 工具调用 ${run.toolCallCount} 次，涉及 ${run.toolStats.length} 个工具：`);
  if (run.toolStats.length) {
    for (const stat of run.toolStats) {
      const extra = stat.fail
        ? `  （注入故障 ${stat.inducedFaults} / 调用异常 ${stat.callFailed}）`
        : '';
      echo.log(
        `         ${stat.tool.padEnd(20)} ${String(stat.calls).padStart(2)} 次  ok ${stat.ok} / fail ${stat.fail}  平均 ${stat.avgMs}ms${extra}`,
      );
    }
  } else {
    echo.log('         （无）');
  }

  const reasoning = (run.thinking ?? []).filter((item) => item.source === 'reasoning_content');
  echo.log(
    `[出口] 思维链：reasoning_content ${reasoning.length} 段${reasoning.length ? '' : '（该模型未返回，deepseek-reasoner 才有）'}，模型文字输出 ${(run.outputs ?? []).length} 段`,
  );
  if (run.decisions?.length) {
    const seq = run.decisions
      .map((item) => `r${item.round}:${item.toolCalls.map((call) => call.tool).join('+')}`)
      .join(' -> ');
    echo.log(`[出口] 决策序列：${seq}`);
  }
  echo.log(`[出口] 轨迹：${run.traceFile}`);
}

function printSessionStats(metrics, echo = console) {
  const stats = metrics.snapshot();
  echo.log('');
  echo.log(`[累计] 模型调用=${stats.llmCalls}  工具调用=${stats.toolCallCount}  轨迹耗时=${stats.elapsedMs}ms`);
  echo.log(
    `[累计] tokens 输入=${stats.usage.prompt} 输出=${stats.usage.completion} 合计=${stats.usage.total} 缓存命中=${stats.usage.cached}`,
  );
  echo.log('[累计] 工具使用次数：');
  echo.log(metrics.formatToolTable());
  echo.log(`[累计] 思维链 ${stats.thinkingCount} 段，模型输出 ${stats.outputCount} 段`);
  echo.log('');
}

async function runRepl({ session, registry, memory, kb, metrics, trace }) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  // 逐行队列：管道输入时 readline 会一次性吐出所有行，
  // 直接用 question() 串起来会丢行（只处理第一条），所以自己缓冲。
  const buffered = [];
  const waiters = [];
  let closed = false;

  rl.on('line', (line) => {
    if (waiters.length) waiters.shift()(line);
    else buffered.push(line);
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length) waiters.shift()(null);
  });

  const nextLine = () => {
    if (buffered.length) return Promise.resolve(buffered.shift());
    if (closed) return Promise.resolve(null);
    return new Promise((resolve) => waiters.push(resolve));
  };

  console.log('交互模式：/help 看命令，/exit 退出；对话历史跨轮保留。\n');

  for (;;) {
    process.stdout.write('you> ');
    const line = await nextLine();
    if (line === null) break;

    const input = String(line ?? '').trim();
    if (!input) continue;

    if (input === '/exit' || input === '/quit') break;
    if (input === '/help') {
      console.log(`\n${HELP}\n`);
      continue;
    }
    if (input === '/reset') {
      session.reset();
      metrics.reset();
      console.log('[harness] 已清空对话历史与指标（记忆库与知识库不受影响）\n');
      continue;
    }
    if (input === '/tools') {
      console.log('');
      for (const tool of registry.describe()) {
        console.log(`- ${tool.name} [${tool.kind}] ${preview(tool.description, 90)}`);
      }
      console.log('');
      continue;
    }
    if (input === '/memory') {
      const records = memory.list(10);
      console.log('');
      if (!records.length) console.log('（记忆库为空）');
      for (const record of records) {
        console.log(`- [${String(record.ts ?? '').slice(0, 16).replace('T', ' ')}] ${record.text}`);
      }
      console.log('');
      continue;
    }
    if (input === '/kb') {
      console.log(`\n${kb.indexSummary()}\n`);
      continue;
    }
    if (input === '/stats') {
      printSessionStats(metrics);
      continue;
    }
    if (input === '/history') {
      console.log(`[harness] 当前历史 ${session.messages.length} 条消息\n`);
      continue;
    }

    const answer = await session.run(input);
    console.log(`\nassistant> ${answer}`);
    printRunReport(session);
    console.log('');
  }

  rl.close();
  console.log('[harness] 退出。');
  printSessionStats(metrics);
  console.log(`轨迹：${trace.file}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }

  const cfg = loadConfig({
    root: args.root ?? undefined,
    maxRounds: args.maxRounds ?? undefined,
    maxModelCalls: args.maxModelCalls ?? undefined,
    model: args.model ?? undefined,
  });

  // 先建模型客户端：缺 key 时立刻失败，不留下空的轨迹文件
  let llm;
  try {
    llm = createLlm(cfg);
  } catch (err) {
    console.error(`[harness] ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const quiet = args.silent || args.json;
  const trace = new Trace({ dir: cfg.paths.logs, runId: newRunId('run'), silent: quiet });
  await trace.init();

  const memory = await new MemoryStore({ dir: cfg.paths.memory }).load();
  const kb = await new KnowledgeBase({ dir: cfg.paths.kb }).index();
  const registry = new ToolRegistry({ cfg, memory, kb, trace });
  await registry.load();

  const metrics = new Metrics();
  const session = new AgentSession({
    cfg,
    llm,
    registry,
    memory,
    kb,
    trace,
    metrics,
    silent: quiet,
    maxModelCalls: cfg.maxModelCalls,
  });

  if (!quiet) {
    console.log(
      `mini-harness   model=${cfg.model}   maxRounds=${cfg.maxRounds}   maxModelCalls=${cfg.maxModelCalls ?? '不限'}`,
    );
    console.log(`工具 ${registry.names().length}：${registry.names().join(', ')}`);
    if (registry.loadErrors.length) {
      const files = registry.loadErrors.map((item) => path.basename(item.file)).join(', ');
      console.log(`加载告警 ${registry.loadErrors.length}：${files}`);
    }
    console.log(`记忆 ${memory.size} 条   知识库 ${kb.size} 个文件   轨迹 ${trace.file}`);
    console.log('');
  }

  if (args.task && !args.repl) {
    const answer = await session.run(args.task);

    if (args.json) {
      console.log(JSON.stringify(session.lastRun, null, 2));
      await trace.flush();
      return;
    }

    console.log(`\nassistant> ${answer}`);
    printRunReport(session);
    await trace.flush();
    return;
  }

  await runRepl({ session, registry, memory, kb, metrics, trace });
  await trace.flush();
}

main().catch(async (err) => {
  console.error(`[harness] 未捕获错误：${err?.stack ?? err}`);
  process.exitCode = 1;
});

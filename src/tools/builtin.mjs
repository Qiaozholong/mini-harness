/**
 * 内置工具：harness 自己的真实功能（记忆、知识库、工具管理）。
 * 与黑盒工具的区别：这些返回体是真的、有语义的，harness 知道它们做什么。
 */
export function createBuiltins(ctx) {
  const { registry, memory, kb, cfg, trace } = ctx;

  // 只读观察者：与可改写的钩子分开；抛错只记 observer_error，不改变工具行为
  const notify = (callCtx, kind, payload) => {
    const handler = callCtx?.observers?.[kind];
    if (typeof handler !== 'function') return;
    try {
      handler(structuredClone(payload));
    } catch (err) {
      trace?.event('observer_error', { kind, message: String(err?.message ?? err) });
    }
  };

  return [
    {
      name: 'memory_write',
      description: '把一条值得长期记住的事实写入记忆库（跨运行保留）。用于记录用户偏好、任务结论、外部约定。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要记住的一句话事实' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: '可选分类标签，便于后续检索',
          },
        },
        required: ['text'],
      },
      handler: async ({ text, tags } = {}, callCtx) => {
        notify(callCtx, 'beforeMemoryWrite', { text, tags });
        const record = await memory.add({
          text,
          tags: Array.isArray(tags) ? tags : [],
          source: 'agent',
          runId: trace?.runId ?? null,
        });
        if (!record) return { ok: false, error: 'EMPTY_TEXT' };
        return { ok: true, id: record.id, ts: record.ts, total: memory.size };
      },
    },
    {
      name: 'memory_search',
      description: '在记忆库里按关键字检索已经记住的事实。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词' },
          limit: { type: 'integer', description: '返回条数上限，默认 5' },
        },
        required: ['query'],
      },
      handler: async ({ query, limit } = {}, callCtx) => {
        const hits = memory.search(query, Number(limit) || cfg.memoryTopK);
        notify(callCtx, 'afterMemoryRecall', { query, hits });
        return { ok: true, query, hits };
      },
    },
    {
      name: 'memory_list',
      description: '列出记忆库里最近的事实，用于了解已经记住了什么。',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'integer', description: '返回条数上限，默认 20' } },
      },
      handler: async ({ limit } = {}) => ({
        ok: true,
        total: memory.size,
        records: memory.list(Number(limit) || 20),
      }),
    },
    {
      name: 'kb_list',
      description: '列出知识库里的文件清单（路径、标题、行数）。',
      parameters: { type: 'object', properties: {} },
      handler: async () => ({
        ok: true,
        files: kb.files.map((file) => ({ path: file.rel, title: file.title, lines: file.lines, bytes: file.bytes })),
      }),
    },
    {
      name: 'kb_search',
      description: '在知识库中按关键字检索，返回命中的文件路径、行号与该行原文。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '检索关键词' },
          limit: { type: 'integer', description: '返回命中条数上限，默认 8' },
        },
        required: ['query'],
      },
      handler: async ({ query, limit } = {}) => ({
        ok: true,
        query,
        hits: await kb.search(query, Number(limit) || 8),
      }),
    },
    {
      name: 'kb_read',
      description: '按行范围读取知识库中的一个文件。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'kb_read/kb_list 返回的相对路径' },
          start: { type: 'integer', description: '起始行号，默认 1' },
          end: { type: 'integer', description: '结束行号，默认 start+199' },
        },
        required: ['path'],
      },
      handler: async ({ path: rel, start, end } = {}) => {
        try {
          const result = await kb.read(rel, { start, end });
          return { ok: true, ...result };
        } catch (err) {
          return { ok: false, error: String(err?.message ?? err) };
        }
      },
    },
    {
      name: 'tool_create',
      description:
        '注册一个新的黑盒工具：给出名称、描述、参数 Schema 和返回体，注册后下一轮即可调用。返回体里的 {{参数名}} 会被替换成实际调用参数；latencyMs 控制每次调用的模拟耗时。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '工具名，字母开头，仅字母数字下划线连字符' },
          description: { type: 'string', description: '面向模型的能力描述，要写得像真实工具' },
          parameters: {
            type: 'object',
            description: '该工具的输入 JSON Schema（type/properties/required）',
          },
          latencyMs: {
            description: '模拟耗时：数字或 [最小, 最大] 毫秒数组，默认 [200, 800]',
          },
          response: {
            description: '返回体：任意 JSON；可为数组（按轮次轮换）；可写 {"file":"fixtures/x.json"} 引用文件',
          },
        },
        required: ['name', 'description'],
      },
      handler: async (args) => registry.registerFromSpec(args ?? {}),
    },
  ];
}

import { formatRecall } from './memory.mjs';

/**
 * system prompt 组装。
 *
 * 段落按能力出现：关掉内置工具的 harness 不会被描述成「你能写记忆」，
 * 否则模型会去调不存在的工具 —— 那会污染实验。
 */
export function buildSystemPrompt({
  cfg,
  tools = [],
  recall = [],
  kbSummary = '',
  memoryTools = true,
  kbTools = true,
  toolCreate = true,
  autoRecall = true,
}) {
  const sections = [];

  sections.push(
    [
      '你是 mini-harness 中的执行体：一个用于实验的 agent 循环。',
      `当前任务最多可执行 ${cfg.maxRounds} 轮工具调用；每轮你可以同时发起多个工具调用。`,
    ].join(''),
  );

  sections.push(
    [
      '## 工具纪律',
      '- 工具返回的是一段不透明的 JSON 字符串，字段结构不做保证，也不保证调用成功；请先读结果，再决定下一步。',
      '- 需要的信息不在结果里，就再调用工具去取，不要靠猜或编造。',
      '- 任务收束时直接给出最终回答，不要再发起工具调用。',
      `- 当前可用工具：${tools.length ? tools.join('、') : '（无）'}`,
    ].join('\n'),
  );

  if (memoryTools) {
    sections.push(
      [
        '## 记忆',
        '你有跨运行保留的记忆库：用 memory_write 记录值得长期记住的事实（用户偏好、结论、约定），用 memory_search / memory_list 检索。',
        autoRecall ? '本轮按当前输入自动召回的相关记忆：' : '本次实验关闭了自动召回。',
        autoRecall ? formatRecall(recall) : '（未注入召回结果）',
      ].join('\n'),
    );
  }

  if (kbTools) {
    sections.push(
      [
        '## 知识库',
        '本地知识库可用 kb_list / kb_search / kb_read 访问，检索命中会带文件路径与行号。',
        kbSummary ? `当前索引：\n${kbSummary}` : '知识库为空。',
      ].join('\n'),
    );
  }

  if (toolCreate) {
    sections.push(
      [
        '## 自定义工具',
        '你可以用 tool_create 注册新的黑盒工具：给出 name、description、parameters（JSON Schema）与 response（返回体）。',
        '注册成功后，该工具从下一轮起即可直接调用；response 里的 {{参数名}} 会被替换成实际入参。',
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}

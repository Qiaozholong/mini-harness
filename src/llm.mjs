/**
 * DeepSeek / OpenAI 兼容 chat completions 客户端。
 * transport 可注入 —— 自测时用假模型，完全不碰网络。
 */
export class LlmError extends Error {
  constructor(message, detail = null) {
    super(message);
    this.name = 'LlmError';
    this.detail = detail;
  }
}

export function createLlm({
  apiKey,
  baseUrl = 'https://api.deepseek.com',
  model = 'deepseek-chat',
  temperature = 0.3,
  requestTimeoutMs = 120000,
  transport,
} = {}) {
  if (typeof transport === 'function') {
    return { model: model ?? 'injected', chat: (request) => transport(request) };
  }

  if (!apiKey) {
    throw new LlmError(
      '缺少 DEEPSEEK_API_KEY：请把 key 写进 harness/.env，或用 node --env-file=.env src/index.mjs 启动',
    );
  }

  const chat = async ({ messages, tools = [] }) => {
    const body = { model, messages, temperature, stream: false };
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }

    let response;
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (err) {
      throw new LlmError(`请求失败：${err?.message ?? err}`, err);
    }

    const raw = await response.text();
    if (!response.ok) throw new LlmError(`DeepSeek HTTP ${response.status}`, raw.slice(0, 800));

    let json;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new LlmError('响应不是合法 JSON', raw.slice(0, 500));
    }

    const choice = json.choices?.[0];
    if (!choice?.message) throw new LlmError('响应缺少 choices[0].message', raw.slice(0, 500));

    return {
      message: choice.message,
      finishReason: choice.finish_reason ?? null,
      usage: json.usage ?? null,
    };
  };

  return { model, chat };
}

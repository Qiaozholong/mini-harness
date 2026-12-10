// 轻量分词与打分：零依赖、确定性。中文/日文按 bigram，拉丁数字按单词。

const CJK_RUN = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g;
const LATIN_WORD = /[a-z0-9_]{2,}/g;

export function tokenize(input = '') {
  const text = String(input).toLowerCase();
  const tokens = new Set();

  for (const word of text.match(LATIN_WORD) ?? []) tokens.add(word);

  for (const run of text.match(CJK_RUN) ?? []) {
    if (run.length === 1) {
      tokens.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
  }

  return [...tokens];
}

// 返回 0..1 的重合度。长 token（bigram/单词）权重更高。
export function scoreTokens(queryTokens, textTokens) {
  if (!queryTokens.length) return 0;
  const pool = new Set(textTokens);
  let matched = 0;
  let total = 0;
  for (const token of queryTokens) {
    const weight = token.length >= 2 ? 2 : 1;
    total += weight;
    if (pool.has(token)) matched += weight;
  }
  return total === 0 ? 0 : matched / total;
}

export function preview(value, limit = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

export function byteSize(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

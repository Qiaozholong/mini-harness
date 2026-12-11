import fs from 'node:fs/promises';
import path from 'node:path';
import { scoreTokens, tokenize } from './text.mjs';

/**
 * 记忆库：memory/facts.jsonl，一行一条事实，跨运行累积。
 * 检索是纯关键字打分（无 embedding），足够实验用且完全确定性。
 */
export class MemoryStore {
  constructor({ dir }) {
    this.dir = dir;
    this.file = path.join(dir, 'facts.jsonl');
    this.records = [];
    this.seq = 0;
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true });
    let raw = '';
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch {
      return this;
    }
    for (const line of raw.split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      try {
        const record = JSON.parse(text);
        if (record?.text) this.records.push(record);
      } catch {
        // 坏行忽略：记忆库允许被人手改坏，不该因此起不来
      }
    }
    return this;
  }

  async add({ text, tags = [], source = 'agent', runId = null } = {}) {
    const clean = String(text ?? '').trim();
    if (!clean) return null;
    this.seq += 1;
    const record = {
      id: `m_${Date.now().toString(36)}_${this.seq.toString(36)}`,
      ts: new Date().toISOString(),
      text: clean,
      tags: Array.isArray(tags) ? tags.map((t) => String(t)) : [],
      source,
      runId,
    };
    this.records.push(record);
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    return record;
  }

  search(query, limit = 5) {
    const queryTokens = tokenize(query);
    if (!queryTokens.length) return [];
    return this.records
      .map((record) => ({
        ...record,
        score: scoreTokens(queryTokens, tokenize(`${record.text} ${record.tags.join(' ')}`)),
      }))
      .filter((record) => record.score > 0)
      .sort((a, b) => b.score - a.score || String(b.ts).localeCompare(String(a.ts)))
      .slice(0, limit)
      .map((record) => ({ ...record, score: Number(record.score.toFixed(3)) }));
  }

  list(limit = 20) {
    return this.records.slice(-limit);
  }

  /** 快照恢复用：整库替换（同时写盘，保证后续 add 追加到同一份文件） */
  replaceAll(records = []) {
    this.records = (Array.isArray(records) ? records : [])
      .filter((record) => record && typeof record.text === 'string')
      .map((record) => ({ ...record, tags: Array.isArray(record.tags) ? [...record.tags] : [] }));
    this.seq = this.records.length;
    return this.records;
  }

  /** 把当前内存里的记录整体写回 facts.jsonl */
  async persist() {
    await fs.mkdir(this.dir, { recursive: true });
    const body = this.records.map((record) => JSON.stringify(record)).join('\n');
    await fs.writeFile(this.file, body ? `${body}\n` : '', 'utf8');
    return this.records.length;
  }

  get size() {
    return this.records.length;
  }
}

export function formatRecall(hits = []) {
  if (!hits.length) return '（暂无召回的记忆）';
  return hits
    .map((hit) => {
      const tags = hit.tags?.length ? ` #${hit.tags.join(' #')}` : '';
      const when = String(hit.ts ?? '').slice(0, 16).replace('T', ' ');
      return `- [${when}]${tags} ${hit.text}`;
    })
    .join('\n');
}

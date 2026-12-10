import fs from 'node:fs/promises';
import path from 'node:path';
import { scoreTokens, tokenize } from './text.mjs';

const ALLOWED_EXT = new Set(['.md', '.markdown', '.txt', '.json', '.yml', '.yaml']);

/**
 * 知识库：kb/ 目录递归索引，支持列出、关键字检索（带行号）、按行范围读取。
 * 只读、只允许访问 kb 目录内部的路径。
 */
export class KnowledgeBase {
  constructor({ dir }) {
    this.dir = path.resolve(dir);
    this.files = [];
    this.cache = new Map();
  }

  async index() {
    const found = await this.#walk(this.dir);
    const files = [];

    for (const full of found) {
      let text;
      try {
        text = await fs.readFile(full, 'utf8');
      } catch {
        continue;
      }
      const rel = path.relative(this.dir, full).split(path.sep).join('/');
      const lines = text.split(/\r?\n/);
      this.cache.set(rel, lines);
      const heading = lines.find((line) => line.trim().startsWith('#'));
      const firstText = lines.find((line) => line.trim());
      files.push({
        rel,
        bytes: Buffer.byteLength(text, 'utf8'),
        lines: lines.length,
        title: String(heading ?? firstText ?? '').replace(/^#+\s*/, '').trim().slice(0, 80),
      });
    }

    files.sort((a, b) => a.rel.localeCompare(b.rel));
    this.files = files;
    return this;
  }

  async #walk(dir) {
    const out = [];
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await this.#walk(full)));
        continue;
      }
      if (!ALLOWED_EXT.has(path.extname(entry.name).toLowerCase())) continue;
      out.push(full);
    }
    return out;
  }

  indexSummary(limit = 40) {
    if (!this.files.length) return '（知识库为空）';
    return this.files
      .slice(0, limit)
      .map((file) => `- ${file.rel}（${file.title || '无标题'}，${file.lines} 行）`)
      .join('\n');
  }

  async search(query, limit = 8) {
    const queryTokens = tokenize(query);
    if (!queryTokens.length) return [];
    const hits = [];
    for (const file of this.files) {
      const lines = this.cache.get(file.rel) ?? [];
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.trim()) continue;
        const score = scoreTokens(queryTokens, tokenize(line));
        if (score <= 0) continue;
        hits.push({
          path: file.rel,
          line: i + 1,
          score: Number(score.toFixed(3)),
          text: line.trim().slice(0, 240),
        });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
    return hits.slice(0, limit);
  }

  async read(rel, { start = 1, end = 200 } = {}) {
    const safeRel = String(rel ?? '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');

    const base = this.dir;
    const abs = path.resolve(base, safeRel);
    if (abs !== base && !abs.startsWith(`${base}${path.sep}`)) {
      throw new Error(`路径越界：${rel}`);
    }

    let lines = this.cache.get(safeRel);
    if (!lines) {
      const text = await fs.readFile(abs, 'utf8');
      lines = text.split(/\r?\n/);
      this.cache.set(safeRel, lines);
    }

    const total = lines.length;
    const from = Math.max(1, Number(start) || 1);
    let to = Number(end) || from + 199;
    if (to > total) to = total;
    if (to < from) to = from;

    return {
      path: safeRel,
      total,
      from,
      to,
      lines: lines.slice(from - 1, to).map((text, index) => ({ n: from + index, text })),
    };
  }

  get size() {
    return this.files.length;
  }
}

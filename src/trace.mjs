import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 轨迹记录器。
 * harness 不对异常做判定，只负责把每一轮、每次工具调用原样落盘，
 * 让人在 harness 外部回看 `logs/<runId>.jsonl`。
 */
export class Trace {
  constructor({ dir, runId, silent = false, echo = console }) {
    this.dir = dir;
    this.runId = runId;
    this.silent = silent;
    this.echo = echo;
    this.file = path.join(dir, `${runId}.jsonl`);
    this.queue = Promise.resolve();
    this.events = 0;
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    await fs.appendFile(this.file, '', 'utf8');
    return this;
  }

  event(type, data = {}) {
    // runId 自动注入每条事件：同一份轨迹内也能用它把跨文件的结构串起来
    const record = { ts: new Date().toISOString(), type, runId: this.runId, ...data };
    this.events += 1;
    const line = `${JSON.stringify(record)}\n`;
    this.queue = this.queue.then(() => fs.appendFile(this.file, line, 'utf8')).catch(() => {});
    return record;
  }

  log(message = '') {
    if (this.silent) return;
    this.echo.log(message);
  }

  /**
   * 审计通道：写进与轨迹分开的文件，永不进 messages。
   * 给「只归档、不给模型看」的数据用（长期实验的设备记录、宿主侧决策依据）。
   */
  async audit(kind, payload = {}) {
    const dir = this.auditDir ?? path.join(this.dir, '..', 'audit');
    await fs.mkdir(dir, { recursive: true });
    const file = this.auditFile ?? path.join(dir, `${this.runId}.jsonl`);
    const line = `${JSON.stringify({ ts: new Date().toISOString(), runId: this.runId, kind, payload })}\n`;
    await fs.appendFile(file, line, 'utf8');
    this.auditFile = file;
    this.event('audit_written', { kind, bytes: Buffer.byteLength(line, 'utf8'), file });
    return { file, bytes: Buffer.byteLength(line, 'utf8') };
  }

  async flush() {
    await this.queue;
  }
}

export function newRunId(prefix = 'run') {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const salt = Math.random().toString(36).slice(2, 6);
  return `${prefix}-${stamp}-${salt}`;
}

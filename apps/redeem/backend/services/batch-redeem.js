'use strict';

// 批量兑换任务调度：借鉴 newapi-batch-redeem（Apache-2.0，vendor 参考档案）的
// 「从码列表批量处理 + 频率控制 + 结果报告」思路，但**不复制它的裸调上游逻辑**。
//
// Bootes 的安全边界：真正兑换必须走自研的原子领取 + 状态机（code-state-machine）
// 与退卡流程，不能绕过幂等/归属校验直接 POST /api/user/topup。因此本模块是一个
// 与 I/O 解耦的调度器：调用方注入 redeemFn(code, index) -> Promise<{ok, message}>，
// 调度器只负责批量化、限频、去重、失败统计与结果导出。
//
// 纯逻辑、无 DB / 无网络 / 无外部依赖，便于单测与嵌入后台批量核销工具。

const BATCH_STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  DONE: 'done',
  CANCELLED: 'cancelled',
});

class BatchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BatchError';
    this.code = code;
  }
}

/**
 * 解析码列表文本：每行一个，忽略空行与 # 注释，去重并保持首次出现顺序。
 * @param {string} text
 * @returns {{codes: string[], duplicates: string[]}}
 */
function parseCodes(text) {
  if (typeof text !== 'string') return { codes: [], duplicates: [] };
  const seen = new Set();
  const codes = [];
  const duplicates = [];
  for (const raw of text.split(/\r?\n/)) {
    const code = raw.trim();
    if (!code || code.startsWith('#')) continue;
    if (seen.has(code)) {
      duplicates.push(code);
      continue;
    }
    seen.add(code);
    codes.push(code);
  }
  return { codes, duplicates };
}

/**
 * 计算相邻两次调用的节流等待（毫秒）。
 * delayMs <= 0 表示不限频。第一个任务不等待。
 * @param {number} index 从 1 开始的任务序号
 * @param {number} delayMs
 */
function throttleWait(index, delayMs) {
  if (index <= 1 || !Number.isFinite(delayMs) || delayMs <= 0) return 0;
  return delayMs;
}

/**
 * 生成批量任务结果报告。
 * @param {Array<{code:string, ok:boolean, message:string, attempts:number}>} results
 */
function buildReport(results) {
  const ok = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  return {
    total: results.length,
    succeeded: ok.length,
    failed: failed.length,
    successRate: results.length ? ok.length / results.length : 0,
    failures: failed.map((r) => ({ code: r.code, message: r.message, attempts: r.attempts })),
    details: results.map((r) => ({ code: r.code, ok: r.ok, message: r.message, attempts: r.attempts })),
  };
}

/**
 * BatchRedeemer：批量调度器。
 *
 * 构造参数：
 *  - redeemFn(code, index) => Promise<{ok, message}>  由调用方注入（必须复用原子领取）
 *  - delayMs        相邻任务的最小间隔（限频，默认 0）
 *  - maxAttempts    单码最大尝试次数（默认 1，含首次）
 *  - sleep          可注入的休眠函数（测试用），默认 (ms)=>new Promise(r=>setTimeout(r,ms))
 *  - onProgress     可选回调 (done, total, result)
 */
class BatchRedeemer {
  constructor(redeemFn, opts = {}) {
    if (typeof redeemFn !== 'function') {
      throw new BatchError('INVALID_REDEEM_FN', 'redeemFn 必须是函数');
    }
    this.redeemFn = redeemFn;
    this.delayMs = opts.delayMs || 0;
    this.maxAttempts = Math.max(1, opts.maxAttempts || 1);
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.onProgress = opts.onProgress || (() => {});
    this.status = BATCH_STATUS.PENDING;
    this.cancelled = false;
  }

  cancel() {
    this.cancelled = true;
    this.status = BATCH_STATUS.CANCELLED;
  }

  /**
   * 执行批量任务。返回 { status, report }。
   * @param {string[]} codes 已解析去重的码列表
   */
  async run(codes) {
    if (!Array.isArray(codes)) {
      throw new BatchError('INVALID_CODES', 'codes 必须是数组');
    }
    if (this.cancelled) return { status: BATCH_STATUS.CANCELLED, report: buildReport([]) };
    this.status = BATCH_STATUS.RUNNING;
    const results = [];

    for (let i = 0; i < codes.length; i++) {
      if (this.cancelled) break;
      const code = codes[i];
      const wait = throttleWait(i + 1, this.delayMs);
      if (wait > 0) await this.sleep(wait);

      let attempts = 0;
      let last = { ok: false, message: '未执行' };
      while (attempts < this.maxAttempts && !this.cancelled) {
        attempts++;
        try {
          const r = await this.redeemFn(code, i);
          last = {
            ok: !!(r && r.ok),
            message: (r && r.message) || (r && r.msg) || '',
          };
        } catch (e) {
          last = { ok: false, message: (e && e.message) || String(e) };
        }
        if (last.ok) break;
        // 失败且还有重试：等待一个间隔再试（同样受限频保护）
        if (attempts < this.maxAttempts && this.delayMs > 0) {
          await this.sleep(this.delayMs);
        }
      }
      const result = { code, ok: last.ok, message: last.message, attempts };
      results.push(result);
      this.onProgress(results.length, codes.length, result);
    }

    if (!this.cancelled) this.status = BATCH_STATUS.DONE;
    return { status: this.status, report: buildReport(results) };
  }
}

module.exports = {
  BATCH_STATUS,
  BatchError,
  parseCodes,
  throttleWait,
  buildReport,
  BatchRedeemer,
};

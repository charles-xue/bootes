'use strict';

// One API 用量自动回拉：把上游消费日志同步进本地商务账本，闭合「发卡→兑换→用量→成本→毛利」循环。
//
// 为什么需要：毛利看板（commerce.getMargins）读 cdb.getDailyCost，之前只能靠人工上报
// POST /api/commerce-admin/usage，实际运营中几乎不会被填，看板恒为空。本服务定时从
// One API 的 GET /api/log/?type=2 拉取消费日志，按 token_name / token_id 映射回用户与订单，
// 去重后写入 commerce-db.usage_records，并顺带刷新 usage-ledger 的剩余额度。
//
// 设计：
//   - 只依赖注入的 db（主库）与 oneapi-client / commerce-db / usage-ledger；
//   - 幂等：以 One API 日志 id 为去重键（local synced_logs 表），重复同步不重复计成本；
//   - 成本折算：One API 的 quota 是内部额度单位，按 env COST_PER_QUOTA 折算为分（默认 0.002 分/配额）；
//   - 未配置 One API 或映射不到用户时静默跳过，绝不阻断主流程。

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('fs');
const oneapi = require('./oneapi-client');
const cdb = require('./commerce-db');
const usage = require('./usage-ledger');

const dbPath = process.env.SYNC_DB_PATH || path.join(__dirname, '../../../data/usage-sync.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS synced_logs (
    log_id INTEGER PRIMARY KEY,
    synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS sync_state (
    key VARCHAR(30) PRIMARY KEY,
    value TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

// 细粒度用量明细（对标 sub2api-relay 的 UsageRecord）：用户可见的每次调用，
// 供「近期调用 + 按模型筛选 + 按模型汇总」使用。与 commerce-db 的成本汇总表互补。
db.exec(`
  CREATE TABLE IF NOT EXISTS usage_detail (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    log_id INTEGER UNIQUE,
    user_id INTEGER,
    order_id VARCHAR(36),
    model VARCHAR(100),
    status_code INTEGER,
    prompt_tokens INTEGER DEFAULT 0,
    completion_tokens INTEGER DEFAULT 0,
    cache_read_tokens INTEGER DEFAULT 0,
    cache_creation_tokens INTEGER DEFAULT 0,
    quota INTEGER DEFAULT 0,
    cost_cents INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_detail_user ON usage_detail(user_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_detail_model ON usage_detail(model)`);

// 每 1 One API quota 折算的人民币「分」。默认 0.002 分/配额（即 1000 配额 = 2 分 = ¥0.02）。
// 可按上游实际结算价通过 COST_PER_QUOTA_CENTS 调整。
const COST_PER_QUOTA_CENTS = Math.max(0, Number(process.env.COST_PER_QUOTA_CENTS ?? 0.002));
const MAX_PAGES = Math.max(1, Math.min(Number(process.env.USAGE_SYNC_MAX_PAGES) || 5, 100));

function getState(key, fallback = null) {
  const row = db.prepare('SELECT value FROM sync_state WHERE key = ?').get(key);
  return row ? row.value : fallback;
}
function setState(key, value) {
  db.prepare(`
    INSERT INTO sync_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `).run(key, String(value));
}

function alreadySynced(logId) {
  return Boolean(db.prepare('SELECT 1 FROM synced_logs WHERE log_id = ?').get(logId));
}
function markSynced(logId) {
  db.prepare('INSERT OR IGNORE INTO synced_logs (log_id) VALUES (?)').run(logId);
}

// 建立 token_id/token_name -> { userId, orderId } 映射。
// credential 记录 token_id 与 order_id，orders 表有 user_id，token_name 形如 redeem:<order前8位>。
function buildTokenMap(mainDb, tokens) {
  const map = new Map();
  try {
    // 凭据库：token_id / token_name -> order_id（独立 DB）
    let credRows = [];
    try {
      credRows = require('./credential-store').db.prepare(
        'SELECT order_id, token_id, token_name, user_id FROM credentials WHERE token_id IS NOT NULL'
      ).all();
    } catch (_) { /* 凭据库不可用时退化为按名称匹配 */ }
    for (const c of credRows) {
      const order = mainDb.getOrder ? mainDb.getOrder(c.order_id) : null;
      const owner = { userId: order?.user_id || c.user_id || null, orderId: c.order_id };
      if (c.token_id != null) map.set(`id:${c.token_id}`, owner);
      if (c.token_name) map.set(`name:${c.token_name}`, owner);
    }
    // 上游令牌列表兜底：token_name 中的 redeem:<前缀> 关联订单
    for (const t of tokens || []) {
      if (!t || !t.name) continue;
      const m = String(t.name).match(/^redeem:([0-9a-f-]{8})/i);
      if (!m) continue;
      const rows = mainDb.db?.prepare
        ? mainDb.db.prepare(`SELECT order_id, user_id FROM orders WHERE order_id LIKE ?`).all(`${m[1]}%`)
        : [];
      if (rows[0]) {
        const owner = { userId: rows[0].user_id, orderId: rows[0].order_id };
        map.set(`id:${t.id}`, owner);
        map.set(`name:${t.name}`, owner);
      }
    }
  } catch (_) { /* 映射失败则全部按未归属处理，不影响同步主流程 */ }
  return map;
}

/**
 * 从 One API 拉取消费日志并写入本地成本账本。
 * @param {Object} mainDb 主库（注入，避免直接 require 造成测试耦合）
 * @returns {Promise<{pulled, ingested, skipped, costCents, error?}>}
 */
async function syncUsage(mainDb) {
  const result = { pulled: 0, ingested: 0, skipped: 0, costCents: 0 };
  if (!oneapi.isConfigured()) return { ...result, error: 'One API 未配置' };

  try {
    cdb.initCommerceDatabase();
    const tokens = await oneapi.listTokens().catch(() => []);
    const tokenMap = buildTokenMap(mainDb, tokens);

    const sinceSec = Number(getState('last_sync_ts', '0')) || 0;
    const nowSec = Math.floor(Date.now() / 1000);
    let newestTs = sinceSec;

    for (let page = 0; page < MAX_PAGES; page++) {
      const logs = await oneapi.getLogs({
        type: 2, startTimestamp: sinceSec, endTimestamp: nowSec, page,
      });
      if (!logs.length) break;
      result.pulled += logs.length;

      for (const log of logs) {
        const logId = Number(log.id);
        if (logId && alreadySynced(logId)) { result.skipped += 1; continue; }

        const owner = tokenMap.get(`id:${log.token_id}`) ||
          (log.token_name ? tokenMap.get(`name:${log.token_name}`) : null);
        const quota = Math.max(0, Number(log.quota) || 0);
        // recordUsage 要求整数分，四舍五入；极小成本归零但日志仍去重，避免重复处理。
        const costInt = Math.round(quota * COST_PER_QUOTA_CENTS);

        try {
          cdb.recordUsage({
            userId: owner?.userId || null,
            orderId: owner?.orderId || null,
            model: log.model_name || 'unknown',
            promptTokens: log.prompt_tokens || 0,
            completionTokens: log.completion_tokens || 0,
            costCents: costInt,
          });
          result.costCents += costInt;
          // 写入用户可见的细粒度明细（失败不影响成本汇总主流程）
          try {
            db.prepare(`
              INSERT OR IGNORE INTO usage_detail
                (log_id, user_id, order_id, model, status_code, prompt_tokens, completion_tokens,
                 cache_read_tokens, cache_creation_tokens, quota, cost_cents, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(?, 'unixepoch'))
            `).run(
              logId || null, owner?.userId || null, owner?.orderId || null,
              log.model_name || 'unknown', Number(log.status_code) || null,
              Number(log.prompt_tokens) || 0, Number(log.completion_tokens) || 0,
              Number(log.cache_read_tokens) || 0, Number(log.cache_creation_tokens) || 0,
              quota, costInt, Number(log.created_at) || Math.floor(Date.now() / 1000)
            );
          } catch (_) { /* 明细写入失败不影响主流程 */ }
        } catch (_) { result.skipped += 1; }

        // 刷新额度账本：用日志里的 token_name 找 ledger 条目，按 quota 扣减剩余
        if (owner?.orderId && log.token_id) {
          const led = usage.get(log.token_id, owner.orderId);
          if (led) {
            usage.sync({
              tokenId: log.token_id, orderId: owner.orderId,
              remainQuota: Math.max(0, led.remain_quota - quota),
            });
          }
        }

        if (logId) markSynced(logId);
        result.ingested += 1;
        if (Number(log.created_at) > newestTs) newestTs = Number(log.created_at);
      }
      if (logs.length < 10) break; // One API 默认每页 10 条（ItemsPerPage）
    }

    if (newestTs > sinceSec) setState('last_sync_ts', newestTs);
    return result;
  } catch (error) {
    return { ...result, error: error.message };
  }
}

// 用户可见的用量明细：按 user_id 强制过滤；支持 model / status 筛选与分页。
function listDetail({ userId, model = 'all', statusCode = 'all', page = 1, pageSize = 20 } = {}) {
  if (!userId) return { items: [], meta: { page, pageSize, total: 0, totalPages: 1 }, models: [] };
  const where = ['user_id = ?'];
  const args = [userId];
  if (model && model !== 'all') { where.push('model = ?'); args.push(String(model)); }
  if (statusCode && statusCode !== 'all') {
    where.push('status_code = ?');
    args.push(Number(statusCode) || 0);
  }
  const clause = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS n FROM usage_detail WHERE ${clause}`).get(...args).n;
  const p = Math.max(1, Number(page) || 1);
  const size = Math.min(50, Math.max(1, Number(pageSize) || 20));
  const items = db.prepare(`
    SELECT id, model, status_code, prompt_tokens, completion_tokens, cache_read_tokens,
      cache_creation_tokens, quota, cost_cents, created_at
    FROM usage_detail WHERE ${clause} ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(...args, size, (p - 1) * size);
  const models = db.prepare(`
    SELECT DISTINCT model FROM usage_detail WHERE user_id = ? ORDER BY model
  `).all(userId).map((r) => r.model).filter(Boolean);
  return {
    items,
    meta: { page: p, pageSize: size, total, totalPages: Math.max(1, Math.ceil(total / size)) },
    models,
  };
}

// 按模型汇总：用户维度的 token / 成本分布，对标竞品的 usage-summary。
function summaryByModel(userId) {
  if (!userId) return [];
  return db.prepare(`
    SELECT model, COUNT(*) AS requests,
      SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens, SUM(cost_cents) AS cost_cents
    FROM usage_detail WHERE user_id = ? GROUP BY model ORDER BY cost_cents DESC
  `).all(userId);
}

function close() { db.close(); }

module.exports = {
  db, syncUsage, getState, setState, listDetail, summaryByModel,
  COST_PER_QUOTA_CENTS, close, _dbPath: dbPath,
};

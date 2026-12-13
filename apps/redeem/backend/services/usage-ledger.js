'use strict';

// 用量账本：为已发放的 API 令牌记录用量、回收剩余额度、按阈值告警并标记停用。
// 独立于主 db.js 与 oneapi-client.js —— 前者并行会话在改，后者只负责建令牌。
// 账本只存 token_id / 用量 / 状态，不存 API key（key 仍在 credentials.db）。

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const dbPath = process.env.USAGE_DB_PATH ||
  path.join(__dirname, '../../../data/usage.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS usage_ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id INTEGER,
    order_id VARCHAR(36),
    user_id INTEGER,
    used_quota INTEGER NOT NULL DEFAULT 0,
    remain_quota INTEGER NOT NULL DEFAULT 0,
    alert_threshold REAL NOT NULL DEFAULT 0.2,
    status VARCHAR(20) NOT NULL DEFAULT 'active',
    last_sync_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(token_id, order_id)
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_id INTEGER,
    kind VARCHAR(30) NOT NULL,
    detail TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_ledger(user_id)`);

const DEFAULT_THRESHOLD = Number(process.env.QUOTA_ALERT_THRESHOLD || 0.2);

function _event(tokenId, kind, detail) {
  db.prepare('INSERT INTO usage_events (token_id, kind, detail) VALUES (?, ?, ?)')
    .run(tokenId || null, kind, String(detail || '').slice(0, 500));
}

/** Register (or refresh) a token's quota baseline. */
function register({ tokenId, orderId, userId, remainQuota, alertThreshold }) {
  const remain = Math.max(0, Number(remainQuota) || 0);
  const threshold = Math.min(1, Math.max(0, Number(alertThreshold ?? DEFAULT_THRESHOLD)));
  db.prepare(`
    INSERT INTO usage_ledger (token_id, order_id, user_id, remain_quota, alert_threshold)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(token_id, order_id) DO UPDATE SET
      user_id = excluded.user_id, remain_quota = excluded.remain_quota,
      alert_threshold = excluded.alert_threshold, last_sync_at = datetime('now')
  `).run(tokenId || null, orderId || '', userId || null, remain, threshold);
  return get(tokenId, orderId);
}

function get(tokenId, orderId) {
  return db.prepare(`
    SELECT * FROM usage_ledger WHERE token_id = ? AND order_id = ?
  `).get(tokenId || null, orderId || '') || null;
}

/** Sync the latest remaining quota from One API and recompute status. */
function sync({ tokenId, orderId, remainQuota, initialQuota }) {
  const row = get(tokenId, orderId);
  if (!row) return null;
  const remain = Math.max(0, Number(remainQuota) || 0);
  const total = Math.max(remain, Number(initialQuota) || row.remain_quota || 0);
  const used = Math.max(0, total - remain);
  const ratio = total > 0 ? remain / total : 0;

  let status = 'active';
  if (remain <= 0) status = 'exhausted';
  else if (ratio <= row.alert_threshold) status = 'low';

  db.prepare(`
    UPDATE usage_ledger SET used_quota = ?, remain_quota = ?, status = ?,
      last_sync_at = datetime('now') WHERE id = ?
  `).run(used, remain, status, row.id);

  if (status === 'exhausted' && row.status !== 'exhausted') {
    _event(tokenId, 'exhausted', `order=${orderId} remain=${remain}`);
  } else if (status === 'low' && row.status !== 'low') {
    _event(tokenId, 'low_quota', `order=${orderId} ratio=${ratio.toFixed(3)}`);
  }
  return get(tokenId, orderId);
}

/** Manually disable a token (e.g. refund / abuse). */
function disable({ tokenId, orderId, reason }) {
  const row = get(tokenId, orderId);
  if (!row) return null;
  db.prepare(`UPDATE usage_ledger SET status='disabled' WHERE id = ?`).run(row.id);
  _event(tokenId, 'disabled', reason || 'manual');
  return get(tokenId, orderId);
}

function listForUser(userId, limit = 50) {
  if (!userId) return [];
  return db.prepare(`
    SELECT * FROM usage_ledger WHERE user_id = ?
    ORDER BY id DESC LIMIT ?
  `).all(userId, Math.max(1, Math.min(limit, 200)));
}

function listAlerts(limit = 100) {
  return db.prepare(`
    SELECT * FROM usage_events WHERE kind IN ('low_quota','exhausted','disabled')
    ORDER BY id DESC LIMIT ?
  `).all(Math.max(1, Math.min(limit, 500)));
}

function totals() {
  return db.prepare(`
    SELECT COUNT(*) AS tokens,
      SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN status='low' THEN 1 ELSE 0 END) AS low,
      SUM(CASE WHEN status='exhausted' THEN 1 ELSE 0 END) AS exhausted,
      SUM(used_quota) AS used_total
    FROM usage_ledger
  `).get();
}

function close() { db.close(); }

module.exports = {
  db, register, get, sync, disable, listForUser, listAlerts, totals, close,
  _dbPath: dbPath, DEFAULT_THRESHOLD,
};

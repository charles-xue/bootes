'use strict';

// 独立凭据库：记录订单 -> 发放的 API 令牌映射。
// 用独立 SQLite 文件，避免改动并行会话正在编辑的 db.js。
// 令牌 key 只在此库保存，且仅通过已认证的用户中心接口按 owner 返回。

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const dbPath = process.env.CREDENTIAL_DB_PATH ||
  path.join(__dirname, '../../../data/credentials.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS credentials (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id VARCHAR(36) NOT NULL,
    user_id INTEGER,
    email VARCHAR(100),
    provider VARCHAR(30) NOT NULL DEFAULT 'oneapi',
    api_key VARCHAR(512) NOT NULL,
    token_id INTEGER,
    token_name VARCHAR(100),
    remain_quota INTEGER DEFAULT 0,
    status VARCHAR(20) DEFAULT 'issued',
    error_message TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(order_id, provider)
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_credentials_order ON credentials(order_id)`);

function issue({ orderId, userId, email, apiKey, tokenId, tokenName, remainQuota, provider = 'oneapi' }) {
  const stmt = db.prepare(`
    INSERT INTO credentials (order_id, user_id, email, provider, api_key, token_id, token_name, remain_quota, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued')
    ON CONFLICT(order_id, provider) DO UPDATE SET
      api_key = excluded.api_key, token_id = excluded.token_id,
      token_name = excluded.token_name, remain_quota = excluded.remain_quota,
      status = 'issued', error_message = NULL, created_at = datetime('now')
  `);
  stmt.run(orderId, userId || null, email || null, provider, apiKey,
    tokenId || null, tokenName || null, Number(remainQuota) || 0);
}

function markFailed({ orderId, provider = 'oneapi', error }) {
  db.prepare(`
    INSERT INTO credentials (order_id, provider, api_key, status, error_message)
    VALUES (?, ?, '', 'failed', ?)
    ON CONFLICT(order_id, provider) DO UPDATE SET
      status = 'failed', error_message = excluded.error_message
  `).run(orderId, provider, String(error || '').slice(0, 500));
}

// 用户只能看到自己的凭据。
// 安全：归属只认 user_id（下单时由服务端从登录态绑定，用户无法伪造）。
// 曾按 email 匹配，但充值目标邮箱由用户自填、注册又不验证邮箱所有权，
// 攻击者注册受害者邮箱即可读取他人 API key —— 属越权漏洞，已移除。
// email 参数保留仅为兼容旧调用方，不参与归属判断。
function listForUser(userId, _email, limit = 50) {
  if (!userId) return []; // 未登录/无归属不返回任何凭据
  const stmt = db.prepare(`
    SELECT id, order_id, provider, api_key, token_id, token_name, remain_quota, status, error_message, created_at
    FROM credentials
    WHERE user_id = ?
    ORDER BY id DESC LIMIT ?
  `);
  return stmt.all(userId, Math.max(1, Math.min(limit, 200)));
}

function listForOrder(orderId) {
  return db.prepare(`
    SELECT id, order_id, provider, api_key, token_id, token_name, remain_quota, status, error_message, created_at
    FROM credentials WHERE order_id = ? ORDER BY id DESC
  `).all(orderId);
}

function countIssued() {
  return db.prepare(`SELECT COUNT(*) AS n FROM credentials WHERE status='issued'`).get().n;
}

function close() { db.close(); }

module.exports = {
  db, issue, markFailed, listForUser, listForOrder, countIssued, close,
  _dbPath: dbPath,
};

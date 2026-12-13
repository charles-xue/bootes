'use strict';

// 子 Key 分发台账（对标 sub2api-relay 的 ApiKey 模型）。
// 独立 SQLite，避免触碰并行会话正在编辑的 db.js / commerce-db.js。
// 只存元数据与归属，真正的 key 来自 One API；所有查询强制按 owner_user_id 过滤。

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const dbPath = process.env.SUBKEY_DB_PATH ||
  path.join(__dirname, '../../../data/subkeys.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS subkeys (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_user_id INTEGER NOT NULL,
    parent_credential_id INTEGER NOT NULL,
    parent_token_id INTEGER,
    name VARCHAR(60) NOT NULL,
    key_suffix VARCHAR(12) NOT NULL DEFAULT '',
    token_id INTEGER,
    quota_limit INTEGER DEFAULT 0,
    models TEXT,
    expired_time INTEGER DEFAULT -1,
    status VARCHAR(20) DEFAULT 'active',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_subkeys_owner ON subkeys(owner_user_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_subkeys_parent ON subkeys(parent_credential_id)`);

// 子 Key 额度预算：所有 active 子 Key 的额度上限之和，不能超过主令牌发放额度。
// 防止「一卡多开」无限放大用量——这是竞品模板里 daily/weekly/total quota 的业务本质。
function quotaBudget(parentCredentialId, parentQuota) {
  const used = db.prepare(`
    SELECT COALESCE(SUM(quota_limit), 0) AS n FROM subkeys
    WHERE parent_credential_id = ? AND status = 'active'
  `).get(parentCredentialId).n;
  const cap = Math.max(0, Number(parentQuota) || 0);
  return { used, cap, remaining: Math.max(0, cap - used) };
}

function create({ ownerUserId, parentCredentialId, parentTokenId, name, keySuffix, tokenId, quotaLimit, models, expiredTime }) {
  const info = db.prepare(`
    INSERT INTO subkeys (owner_user_id, parent_credential_id, parent_token_id, name, key_suffix,
      token_id, quota_limit, models, expired_time, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')
  `).run(
    ownerUserId, parentCredentialId, parentTokenId || null,
    String(name || '子 Key').slice(0, 60), String(keySuffix || '').slice(0, 12),
    tokenId || null, Math.max(0, Number(quotaLimit) || 0),
    models ? String(models).slice(0, 200) : null, Number(expiredTime) || -1
  );
  return getById(Number(info.lastInsertRowid));
}

function getById(id) {
  return db.prepare('SELECT * FROM subkeys WHERE id = ?').get(id) || null;
}

function listForParent(ownerUserId, parentCredentialId) {
  if (!ownerUserId) return [];
  return db.prepare(`
    SELECT id, parent_credential_id, name, key_suffix, token_id, quota_limit, models,
      expired_time, status, created_at, updated_at
    FROM subkeys
    WHERE owner_user_id = ? AND parent_credential_id = ?
    ORDER BY id DESC
  `).all(ownerUserId, parentCredentialId);
}

function setStatus(id, status) {
  const info = db.prepare(`
    UPDATE subkeys SET status = ?, updated_at = datetime('now') WHERE id = ?
  `).run(status, id);
  return info.changes ? getById(id) : null;
}

function remove(id) {
  return db.prepare('DELETE FROM subkeys WHERE id = ?').run(id).changes > 0;
}

function countActive(parentCredentialId) {
  return db.prepare(`
    SELECT COUNT(*) AS n FROM subkeys WHERE parent_credential_id = ? AND status = 'active'
  `).get(parentCredentialId).n;
}

function close() { db.close(); }

module.exports = {
  db, quotaBudget, create, getById, listForParent, setStatus, remove, countActive, close,
  _dbPath: dbPath,
};

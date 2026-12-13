'use strict';

// 反代账号池 + 授权会话 + 网关用量：独立 relay.db，不碰 redeem.db / commerce.db。
// 安全要点：
//   - 上游 access_token / refresh_token 用 AES-256-GCM 加密落库，接口绝不回传明文。
//   - 授权会话 state 有时效，回调一次性消费，防 CSRF 与重放。
//   - 调度按 平台+模型+分组 匹配，优先级 + least-recently-used，失败冷却熔断。

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const dbPath = process.env.RELAY_DB_PATH ||
  path.join(__dirname, '../../../data/relay.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// token 加密密钥：生产必须显式配置，否则进程内临时密钥（重启后旧 token 无法解密）。
const TOKEN_SECRET = process.env.RELAY_TOKEN_SECRET;
const PLACEHOLDERS = new Set(['change-me', 'replace-me', 'your-secret-key']);
const effectiveSecret = TOKEN_SECRET && !PLACEHOLDERS.has(TOKEN_SECRET)
  ? crypto.createHash('sha256').update(TOKEN_SECRET).digest()
  : crypto.randomBytes(32);
if (!TOKEN_SECRET || PLACEHOLDERS.has(TOKEN_SECRET)) {
  console.warn('[relay] RELAY_TOKEN_SECRET 未配置或为占位值：使用进程内临时密钥，重启后已存 token 无法解密。生产必须配置强随机值。');
}

function encrypt(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', effectiveSecret, iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, enc].map((b) => b.toString('base64')).join('.');
}

function decrypt(payload) {
  if (!payload) return '';
  const [ivB64, tagB64, encB64] = payload.split('.');
  if (!ivB64 || !tagB64 || !encB64) throw new Error('token 密文格式无效');
  const decipher = crypto.createDecipheriv('aes-256-gcm', effectiveSecret, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(encB64, 'base64')), decipher.final()]).toString('utf8');
}

function now(date = new Date()) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

let txDepth = 0;
function withTransaction(fn) {
  const outer = txDepth === 0;
  if (outer) db.exec('BEGIN IMMEDIATE');
  txDepth += 1;
  try {
    const result = fn();
    txDepth -= 1;
    if (outer) db.exec('COMMIT');
    return result;
  } catch (error) {
    txDepth -= 1;
    if (outer) db.exec('ROLLBACK');
    throw error;
  }
}

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(100) NOT NULL,
      platform VARCHAR(30) NOT NULL,
      base_url VARCHAR(500) NOT NULL DEFAULT '',
      access_token_enc TEXT NOT NULL DEFAULT '',
      refresh_token_enc TEXT NOT NULL DEFAULT '',
      token_expires_at DATETIME,
      groups TEXT DEFAULT '',
      models TEXT DEFAULT '',
      priority INTEGER DEFAULT 100,
      status VARCHAR(20) DEFAULT 'active',
      last_used_at DATETIME,
      fail_count INTEGER DEFAULT 0,
      cool_until DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_relay_acct_platform ON relay_accounts(platform, status);

    CREATE TABLE IF NOT EXISTS oauth_sessions (
      state VARCHAR(64) PRIMARY KEY,
      code_verifier VARCHAR(128) NOT NULL,
      platform VARCHAR(30) NOT NULL,
      account_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      consumed_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS gateway_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      name VARCHAR(100) NOT NULL DEFAULT '',
      key_hash VARCHAR(128) UNIQUE NOT NULL,
      quota INTEGER NOT NULL DEFAULT 100,
      used INTEGER NOT NULL DEFAULT 0,
      status VARCHAR(20) DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_used_at DATETIME
    );
    CREATE INDEX IF NOT EXISTS idx_gw_keys_user ON gateway_keys(user_id, id DESC);

    CREATE TABLE IF NOT EXISTS gateway_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      api_key_id INTEGER,
      user_id INTEGER,
      account_id INTEGER,
      model VARCHAR(100),
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      status_code INTEGER,
      latency_ms INTEGER,
      cost_cents INTEGER DEFAULT 0,
      error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_gw_usage_user ON gateway_usage(user_id, id DESC);
  `);
}

// ---------- OAuth 授权会话 ----------

function saveAuthSession({ state, codeVerifier, platform, accountId = null }) {
  db.prepare(`
    INSERT INTO oauth_sessions (state, code_verifier, platform, account_id)
    VALUES (?, ?, ?, ?)
  `).run(state, codeVerifier, platform, accountId);
}

// 一次性消费 state：校验存在、未消费、10 分钟内创建。
function consumeAuthSession(state) {
  return withTransaction(() => {
    const row = db.prepare(`
      SELECT * FROM oauth_sessions
      WHERE state = ? AND consumed_at IS NULL
        AND created_at >= datetime('now', '-10 minutes')
    `).get(state);
    if (!row) return null;
    db.prepare('UPDATE oauth_sessions SET consumed_at = datetime(\'now\') WHERE state = ?').run(state);
    return row;
  });
}

function cleanStaleSessions() {
  return db.prepare(`
    DELETE FROM oauth_sessions WHERE created_at < datetime('now', '-1 day')
  `).run().changes;
}

// ---------- 账号池 ----------

function upsertAccount({
  id, name, platform, baseUrl, accessToken, refreshToken,
  tokenExpiresAt, groups, models, priority
}) {
  return withTransaction(() => {
    const encAccess = encrypt(accessToken);
    const encRefresh = encrypt(refreshToken);
    if (id) {
      db.prepare(`
        UPDATE relay_accounts SET
          name=?, platform=?, base_url=?, access_token_enc=?, refresh_token_enc=?,
          token_expires_at=?, groups=?, models=?, priority=?, updated_at=datetime('now')
        WHERE id=?
      `).run(name, platform, baseUrl || '', encAccess, encRefresh,
        tokenExpiresAt || null, groups || '', models || '', Number(priority) || 100, id);
      return id;
    }
    const result = db.prepare(`
      INSERT INTO relay_accounts (name, platform, base_url, access_token_enc, refresh_token_enc,
        token_expires_at, groups, models, priority)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(name, platform, baseUrl || '', encAccess, encRefresh,
      tokenExpiresAt || null, groups || '', models || '', Number(priority) || 100);
    return Number(result.lastInsertRowid);
  });
}

function updateTokens(id, { accessToken, refreshToken, tokenExpiresAt }) {
  return db.prepare(`
    UPDATE relay_accounts SET access_token_enc=?, refresh_token_enc=?,
      token_expires_at=?, updated_at=datetime('now') WHERE id=?
  `).run(encrypt(accessToken), refreshToken ? encrypt(refreshToken) : '',
    tokenExpiresAt || null, id);
}

function getAccount(id, { reveal = false } = {}) {
  const row = db.prepare('SELECT * FROM relay_accounts WHERE id = ?').get(id);
  if (!row) return null;
  const safe = { ...row };
  delete safe.access_token_enc;
  delete safe.refresh_token_enc;
  safe.hasAccessToken = Boolean(row.access_token_enc);
  safe.hasRefreshToken = Boolean(row.refresh_token_enc);
  if (reveal) {
    safe.accessToken = decrypt(row.access_token_enc);
    safe.refreshToken = decrypt(row.refresh_token_enc);
  }
  return safe;
}

function listAccounts() {
  return db.prepare('SELECT * FROM relay_accounts ORDER BY priority DESC, id ASC').all()
    .map((row) => {
      const safe = { ...row };
      delete safe.access_token_enc;
      delete safe.refresh_token_enc;
      safe.hasAccessToken = Boolean(row.access_token_enc);
      safe.hasRefreshToken = Boolean(row.refresh_token_enc);
      return safe;
    });
}

function setStatus(id, status) {
  if (!['active', 'disabled'].includes(status)) throw new Error('状态只能是 active / disabled');
  return db.prepare(`UPDATE relay_accounts SET status=?, updated_at=datetime('now') WHERE id=?`)
    .run(status, id);
}

function markUsed(id) {
  return db.prepare(`UPDATE relay_accounts SET last_used_at=datetime('now'), fail_count=0, cool_until=NULL WHERE id=?`).run(id);
}

function markFailure(id, cooldownMin = 5, threshold = 3) {
  const row = db.prepare('SELECT fail_count FROM relay_accounts WHERE id=?').get(id);
  if (!row) return;
  const next = (row.fail_count || 0) + 1;
  const cool = next >= threshold
    ? now(new Date(Date.now() + cooldownMin * 60_000))
    : null;
  db.prepare(`UPDATE relay_accounts SET fail_count=?, cool_until=?, updated_at=datetime('now') WHERE id=?`)
    .run(next, cool, id);
}

function matchesSimple(patterns, value) {
  if (!patterns || !value) return true; // 未配置限制则不限
  const list = String(patterns).split(/[,，;；\s]+/).filter(Boolean);
  if (!list.length) return true;
  return list.some((p) => p === '*' || p === value || (p.endsWith('*') && value.startsWith(p.slice(0, -1))));
}

// 选账号：平台 + 模型匹配 + active + 未冷却，按 优先级 DESC、最近使用 ASC。
function pickAccount({ platform, model }) {
  const candidates = db.prepare(`
    SELECT * FROM relay_accounts
    WHERE platform=? AND status='active'
      AND (cool_until IS NULL OR cool_until <= datetime('now'))
  `).all(platform).filter((row) => matchesSimple(row.models, model));
  candidates.sort((a, b) => {
    if ((b.priority || 0) !== (a.priority || 0)) return (b.priority || 0) - (a.priority || 0);
    return String(a.last_used_at || '').localeCompare(String(b.last_used_at || ''));
  });
  return candidates[0] || null;
}

// 取出账号明文 token（仅服务内部转发用，绝不返回给前端）。
function getAccessToken(id) {
  const row = db.prepare('SELECT access_token_enc, refresh_token_enc, token_expires_at FROM relay_accounts WHERE id=?').get(id);
  if (!row) return null;
  return {
    accessToken: decrypt(row.access_token_enc),
    refreshToken: decrypt(row.refresh_token_enc),
    tokenExpiresAt: row.token_expires_at
  };
}

// ---------- 网关 API Key（HMAC 摘要入库，明文只回传一次） ----------

const GATEWAY_KEY_SECRET = process.env.GATEWAY_KEY_SECRET || String(TOKEN_SECRET || 'gateway-key-fallback');
function hashGatewayKey(key) {
  return crypto.createHmac('sha256', GATEWAY_KEY_SECRET).update(key).digest('hex');
}
function newGatewayKey() {
  return 'bk-' + crypto.randomBytes(24).toString('base64url');
}

function createGatewayKey({ userId, name, quota }) {
  const key = newGatewayKey();
  const q = Math.max(0, Math.trunc(Number(quota)) || 0);
  const result = db.prepare(`
    INSERT INTO gateway_keys (user_id, name, key_hash, quota) VALUES (?, ?, ?, ?)
  `).run(userId || null, String(name || '').slice(0, 100), hashGatewayKey(key), q);
  return { id: Number(result.lastInsertRowid), key, quota: q };
}

function resolveGatewayKey(key) {
  if (!key) return null;
  return db.prepare(`
    SELECT * FROM gateway_keys WHERE key_hash = ? AND status = 'active'
  `).get(hashGatewayKey(key)) || null;
}

function listGatewayKeys(userId) {
  return db.prepare('SELECT id, name, quota, used, status, created_at, last_used_at FROM gateway_keys WHERE user_id=? ORDER BY id DESC LIMIT 50')
    .all(userId);
}

function consumeGatewayKey(id, amount = 1) {
  return withTransaction(() => {
    const row = db.prepare('SELECT * FROM gateway_keys WHERE id=? AND status=?').get(id, 'active');
    if (!row) return { ok: false, reason: 'key 不存在或已停用' };
    if (row.used + amount > row.quota) return { ok: false, reason: '额度已用尽' };
    db.prepare('UPDATE gateway_keys SET used=used+?, last_used_at=datetime(\'now\') WHERE id=?').run(amount, id);
    return { ok: true, remaining: row.quota - row.used - amount };
  });
}

function refundGatewayKey(id, amount = 1) {
  return db.prepare('UPDATE gateway_keys SET used=MAX(0, used-?) WHERE id=?').run(amount, id);
}

function setGatewayKeyStatus(id, status) {
  if (!['active', 'disabled'].includes(status)) throw new Error('状态只能是 active / disabled');
  return db.prepare('UPDATE gateway_keys SET status=? WHERE id=?').run(status, id);
}

// ---------- 网关用量 ----------

function recordUsage({ apiKeyId, userId, accountId, model, promptTokens, completionTokens, statusCode, latencyMs, costCents, error }) {
  return db.prepare(`
    INSERT INTO gateway_usage (api_key_id, user_id, account_id, model, prompt_tokens, completion_tokens,
      status_code, latency_ms, cost_cents, error)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(apiKeyId || null, userId || null, accountId || null, model || 'unknown',
    Math.max(0, Number(promptTokens) || 0), Math.max(0, Number(completionTokens) || 0),
    Number(statusCode) || 0, Math.max(0, Number(latencyMs) || 0),
    Math.max(0, Math.trunc(Number(costCents)) || 0), error ? String(error).slice(0, 500) : null);
}

function listUsage(userId, limit = 50) {
  return db.prepare(`
    SELECT id, api_key_id, account_id, model, prompt_tokens, completion_tokens,
      status_code, latency_ms, cost_cents, error, created_at
    FROM gateway_usage WHERE user_id=? ORDER BY id DESC LIMIT ?
  `).all(userId, Math.max(1, Math.min(limit, 200)));
}

function usageSummary(userId) {
  return db.prepare(`
    SELECT COUNT(*) AS requests, SUM(prompt_tokens + completion_tokens) AS tokens,
      SUM(cost_cents) AS cost_cents
    FROM gateway_usage WHERE user_id=? AND status_code BETWEEN 200 AND 299
  `).get(userId);
}

module.exports = {
  db, initDatabase, withTransaction, encrypt, decrypt, now,
  saveAuthSession, consumeAuthSession, cleanStaleSessions,
  upsertAccount, updateTokens, getAccount, listAccounts, setStatus,
  markUsed, markFailure, pickAccount, getAccessToken,
  createGatewayKey, resolveGatewayKey, listGatewayKeys, consumeGatewayKey,
  refundGatewayKey, setGatewayKeyStatus,
  recordUsage, listUsage, usageSummary
};

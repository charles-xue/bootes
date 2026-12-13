'use strict';

// 运营展示 + 充值续费存储（独立 SQLite，apps/data/business.db）。
//
// 边界说明（多会话并行协作）：
//   - 邀请裂变 / 钱包 / 订阅 / 用量账本由并行会话的 commerce-db.js 与 usage-ledger.js 负责；
//     本模块只做它们未覆盖的两块：①前台公开「套餐目录 + 站点配置」②对已有令牌的真实续费记录。
//   - 独立 DB 文件，不改动共享 db.js（并行会话在用），符合 credential-store 的既有模式。
//   - 业务模型借鉴 vendor/sub2api-relay/REFERENCE.md（Template / SiteSettings / Recharge），
//     只吸收字段设计，不复制代码。
//   - 所有归属只认服务端登录态 user_id，不接受用户自填身份字段。

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('fs');

const dbPath = process.env.BUSINESS_DB_PATH ||
  path.join(__dirname, '../../../data/business.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

function initDatabase() {
  // 套餐展示模板：把扁平卡密字段升级为结构化套餐，供前台目录与后台管理。
  db.exec(`
    CREATE TABLE IF NOT EXISTS plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(100) NOT NULL,
      description TEXT,
      price DECIMAL(10, 2) DEFAULT 0,
      duration_days INTEGER,
      quota INTEGER DEFAULT 0,
      daily_quota INTEGER,
      monthly_quota INTEGER,
      rpm INTEGER,
      concurrent_sessions INTEGER,
      allowed_models TEXT,
      enabled INTEGER DEFAULT 1,
      sort_order INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 站点运营配置：key/value，前台公开读取，后台管理。
  db.exec(`
    CREATE TABLE IF NOT EXISTS site_settings (
      key VARCHAR(50) PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 充值续费记录：对已有令牌叠加额度 / 延长时长 / 覆盖。
  db.exec(`
    CREATE TABLE IF NOT EXISTS recharges (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id VARCHAR(36) UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      credential_id INTEGER NOT NULL,
      mode VARCHAR(20) NOT NULL,
      added_quota INTEGER DEFAULT 0,
      added_days INTEGER DEFAULT 0,
      status VARCHAR(20) DEFAULT 'processing',
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_recharges_user ON recharges(user_id)');

  seedDefaults();
}

// 幂等写默认配置与示例套餐，不覆盖运营已修改的值。
function seedDefaults() {
  const defaults = [
    ['site_title', 'AI 服务充值中心'],
    ['help_content', '购买卡密后在首页验证兑换，完成后到「我的订单」查看 API 令牌。'],
    ['payment_info', ''],
    ['contact_text', ''],
    ['contact_link', ''],
    // 邀请折扣（对标 sub2api-relay 的 site.inviteEnabled / inviteDiscountPercent）：
    // 被邀请人下单时填邀请码直接打折，与「给邀请人返佣」是两条独立的增长机制。
    ['invite_enabled', '0'],
    ['invite_discount_percent', '0'],
  ];
  const ins = db.prepare('INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)');
  for (const [k, v] of defaults) ins.run(k, v);

  const samplePlans = [
    ['chatgpt_plus_month', 'ChatGPT Plus · 月卡', 'ChatGPT Plus 订阅兑换，30 天有效期', 120, 30, 0],
    ['claude_pro_month', 'Claude Pro · 月卡', 'Claude Pro 订阅兑换，30 天有效期', 150, 30, 0],
    ['api_quota_10', 'API 额度包 · 10 元', 'One API 通用额度包，可用于续费', 10, null, 100000],
  ];
  const insPlan = db.prepare(`
    INSERT OR IGNORE INTO plans (code, name, description, price, duration_days, quota, enabled, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  samplePlans.forEach((p, i) => insPlan.run(...p, i));
}

function toNullableInt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

// ============================================
// 套餐模板
// ============================================
function listPlans({ onlyEnabled = true } = {}) {
  return db.prepare(`
    SELECT * FROM plans ${onlyEnabled ? 'WHERE enabled = 1' : ''}
    ORDER BY sort_order ASC, id ASC
  `).all();
}

function getPlan(code) {
  return db.prepare('SELECT * FROM plans WHERE code = ?').get(code) || null;
}

function createPlan(data) {
  const code = String(data.code || '').trim().toLowerCase();
  if (!code || !data.name) throw new Error('套餐 code 与 name 必填');
  if (!/^[a-z0-9_-]{2,50}$/.test(code)) throw new Error('code 仅允许小写字母/数字/下划线/连字符');
  db.prepare(`
    INSERT INTO plans (code, name, description, price, duration_days, quota,
      daily_quota, monthly_quota, rpm, concurrent_sessions, allowed_models, enabled, sort_order)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    code, String(data.name).slice(0, 100), data.description || null,
    Number(data.price) || 0, toNullableInt(data.duration_days), toNullableInt(data.quota),
    toNullableInt(data.daily_quota), toNullableInt(data.monthly_quota),
    toNullableInt(data.rpm), toNullableInt(data.concurrent_sessions),
    data.allowed_models || null, data.enabled === false ? 0 : 1, Number(data.sort_order) || 0
  );
  return getPlan(code);
}

function updatePlan(code, data) {
  const existing = getPlan(code);
  if (!existing) throw new Error('套餐不存在');
  const merged = { ...existing, ...data, code: existing.code };
  db.prepare(`
    UPDATE plans SET name=?, description=?, price=?, duration_days=?, quota=?,
      daily_quota=?, monthly_quota=?, rpm=?, concurrent_sessions=?, allowed_models=?,
      enabled=?, sort_order=?, updated_at=datetime('now') WHERE code=?
  `).run(
    String(merged.name).slice(0, 100), merged.description || null, Number(merged.price) || 0,
    toNullableInt(merged.duration_days), toNullableInt(merged.quota),
    toNullableInt(merged.daily_quota), toNullableInt(merged.monthly_quota),
    toNullableInt(merged.rpm), toNullableInt(merged.concurrent_sessions),
    merged.allowed_models || null, merged.enabled ? 1 : 0,
    Number(merged.sort_order) || 0, existing.code
  );
  return getPlan(code);
}

function deletePlan(code) {
  return db.prepare('DELETE FROM plans WHERE code = ?').run(code).changes === 1;
}

// ============================================
// 站点配置
// ============================================
const PUBLIC_KEYS = [
  'site_title', 'help_content', 'payment_info', 'contact_text', 'contact_link',
  'invite_enabled', 'invite_discount_percent',
];

function getSiteConfig({ publicOnly = false } = {}) {
  const rows = db.prepare('SELECT key, value FROM site_settings').all();
  const out = {};
  for (const row of rows) {
    if (publicOnly && !PUBLIC_KEYS.includes(row.key)) continue;
    out[row.key] = row.value;
  }
  return out;
}

function setSiteConfig(values) {
  const allowed = new Set(PUBLIC_KEYS);
  const stmt = db.prepare(`
    INSERT INTO site_settings (key, value, updated_at)
    VALUES (?, ?, datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
  `);
  let changed = 0;
  for (const [k, v] of Object.entries(values || {})) {
    if (!allowed.has(k)) continue;
    stmt.run(k, String(v ?? ''));
    changed += 1;
  }
  return changed;
}

// ============================================
// 邀请折扣下单预览（对标 sub2api-relay 的 buildOrderPreview）
// ============================================
// 站点可开启「被邀请人下单立减 X%」。resolveInvite(code) 由调用方注入（查用户邀请码），
// 返回 inviterUserId 或 null，避免本模块耦合并行会话的 commerce-db。
// 业务规则：邀请码必须存在；禁止用自己的邀请码；未开启邀请折扣时忽略邀请码。
function previewOrder({ planCode, inviteCode, userId, resolveInvite }) {
  const plan = getPlan(String(planCode || '').trim().toLowerCase());
  if (!plan) throw new Error('套餐不存在');
  if (!plan.enabled) throw new Error('套餐已下架');

  const originalPrice = Number(plan.price) || 0;
  const cfg = getSiteConfig();
  const enabled = cfg.invite_enabled === '1' || cfg.invite_enabled === 'true';
  const percent = Math.max(0, Math.min(100, Number(cfg.invite_discount_percent) || 0));

  let inviterUserId = null;
  let inviteRejected = null;
  let discount = 0;

  if (inviteCode && String(inviteCode).trim()) {
    if (!enabled || percent <= 0) {
      inviteRejected = 'disabled';
    } else {
      const found = typeof resolveInvite === 'function'
        ? resolveInvite(String(inviteCode).trim().toUpperCase())
        : null;
      if (!found || !found.inviterUserId) {
        inviteRejected = 'invalid';
      } else if (userId && Number(found.inviterUserId) === Number(userId)) {
        inviteRejected = 'self';
      } else {
        inviterUserId = Number(found.inviterUserId);
        // 金额到分：折扣 = 原价 * 百分比，四舍五入到 2 位小数
        discount = Math.round(originalPrice * percent) / 100;
      }
    }
  }

  const finalPrice = Math.max(0, Math.round((originalPrice - discount) * 100) / 100);
  return {
    plan: {
      code: plan.code, name: plan.name, description: plan.description,
      durationDays: plan.duration_days, quota: plan.quota,
    },
    pricing: {
      originalPrice,
      discountPercent: inviterUserId ? percent : 0,
      discountAmount: inviterUserId ? discount : 0,
      finalPrice,
      currency: 'CNY',
    },
    invite: {
      applied: Boolean(inviterUserId),
      inviterUserId,
      rejected: inviteRejected,
    },
  };
}

// ============================================
// 充值续费
// ============================================
function createRecharge({ orderId, userId, credentialId, mode, addedQuota, addedDays }) {
  return db.prepare(`
    INSERT INTO recharges (order_id, user_id, credential_id, mode, added_quota, added_days, status)
    VALUES (?, ?, ?, ?, ?, ?, 'processing')
  `).run(orderId, userId, credentialId, mode, Number(addedQuota) || 0, Number(addedDays) || 0);
}

function updateRecharge(orderId, status, errorMessage = null) {
  return db.prepare('UPDATE recharges SET status = ?, error_message = ? WHERE order_id = ?')
    .run(status, errorMessage, orderId);
}

function listRecharges(userId, limit = 50) {
  return db.prepare('SELECT * FROM recharges WHERE user_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, Math.max(1, Math.min(limit, 200)));
}

function close() { db.close(); }

module.exports = {
  db, initDatabase,
  listPlans, getPlan, createPlan, updatePlan, deletePlan,
  getSiteConfig, setSiteConfig,
  previewOrder,
  createRecharge, updateRecharge, listRecharges,
  close, _dbPath: dbPath,
};

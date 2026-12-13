'use strict';

// 商务域数据层：订阅 / 钱包 / 分组 / 邀请 / 优惠券 / 用量 / 通知。
//
// 设计原则：
//   - 独立 SQLite 文件（commerce.db），不改动 redeem.db 的表结构，避免与并行会话冲突。
//   - 金额一律用「分」的整数，杜绝浮点误差；钱包余额 = 流水求和（单一真相源）。
//   - 所有资金变动走事务 + 唯一 ref_id 幂等，重复调用不会重复入账。
//   - 时间统一 UTC `YYYY-MM-DD HH:MM:SS`，与 redeem.db 保持一致。

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const dbPath = process.env.COMMERCE_DB_PATH ||
  path.join(__dirname, '../../../data/commerce.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

function now(date = new Date()) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

// 可重入事务：subscribe/refund/referral 会在外层事务里调用 postTransaction，
// SQLite 不允许 BEGIN 嵌套，故用深度计数，只在最外层真正开启/提交。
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

function initCommerceDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(50) NOT NULL,
      discount_bps INTEGER DEFAULT 10000,
      monthly_quota INTEGER DEFAULT 0,
      priority INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS user_profiles (
      user_id INTEGER PRIMARY KEY,
      group_id INTEGER DEFAULT 1,
      invite_code VARCHAR(16) UNIQUE,
      invited_by INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS wallet_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      type VARCHAR(30) NOT NULL,
      ref_type VARCHAR(30),
      ref_id VARCHAR(64),
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, type, ref_id)
    );
    CREATE INDEX IF NOT EXISTS idx_wallet_user ON wallet_transactions(user_id, id);

    CREATE TABLE IF NOT EXISTS plans (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code VARCHAR(50) UNIQUE NOT NULL,
      name VARCHAR(100) NOT NULL,
      kind VARCHAR(20) NOT NULL,
      duration_days INTEGER DEFAULT 0,
      quota INTEGER DEFAULT 0,
      price_cents INTEGER NOT NULL,
      status VARCHAR(20) DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      plan_id INTEGER NOT NULL,
      starts_at DATETIME NOT NULL,
      expires_at DATETIME NOT NULL,
      quota INTEGER DEFAULT 0,
      used_quota INTEGER DEFAULT 0,
      status VARCHAR(20) DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id, status);

    CREATE TABLE IF NOT EXISTS referrals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      inviter_id INTEGER NOT NULL,
      invitee_id INTEGER UNIQUE NOT NULL,
      order_id VARCHAR(36) UNIQUE,
      reward_cents INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code VARCHAR(32) UNIQUE NOT NULL,
      type VARCHAR(20) NOT NULL,
      value INTEGER NOT NULL,
      min_spend_cents INTEGER DEFAULT 0,
      max_uses INTEGER DEFAULT 0,
      used_count INTEGER DEFAULT 0,
      expires_at DATETIME,
      status VARCHAR(20) DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS coupon_uses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coupon_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      ref_id VARCHAR(64) NOT NULL,
      discount_cents INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(coupon_id, ref_id)
    );

    CREATE TABLE IF NOT EXISTS usage_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      order_id VARCHAR(36),
      model VARCHAR(100),
      prompt_tokens INTEGER DEFAULT 0,
      completion_tokens INTEGER DEFAULT 0,
      cost_cents INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      channel VARCHAR(20) DEFAULT 'log',
      event VARCHAR(50) NOT NULL,
      recipient TEXT,
      payload TEXT,
      status VARCHAR(20) DEFAULT 'pending',
      error TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 默认分组（幂等）：普通用户 100% 价格、不限额度。
  db.prepare(`INSERT OR IGNORE INTO user_groups (id, code, name, discount_bps, monthly_quota, priority)
              VALUES (1, 'default', '普通用户', 10000, 0, 0)`).run();

  // 兼容旧库：user_profiles.group_id 默认指向 id=1。
  console.log('商务域数据库初始化完成');
}

// ---------- 钱包（流水为单一真相源） ----------

function getBalance(userId) {
  const row = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS balance FROM wallet_transactions WHERE user_id = ?
  `).get(userId);
  return row.balance;
}

function listTransactions(userId, limit = 50, offset = 0) {
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 50, 200));
  return db.prepare(`
    SELECT id, amount, type, ref_type, ref_id, note, created_at
    FROM wallet_transactions WHERE user_id = ?
    ORDER BY id DESC LIMIT ? OFFSET ?
  `).all(userId, safeLimit, Math.max(0, parseInt(offset, 10) || 0));
}

// 通用记账：amount 为带符号整数（分）。ref_id 存在时保证幂等。
function postTransaction({ userId, amount, type, refType = null, refId = null, note = null }) {
  const cents = Math.trunc(Number(amount));
  if (!Number.isInteger(cents) || cents === 0) throw new Error('金额必须是非零整数（分）');
  if (!userId) throw new Error('缺少用户 ID');
  return withTransaction(() => {
    const current = getBalance(userId);
    if (current + cents < 0) throw new Error('余额不足');
    const result = db.prepare(`
      INSERT OR IGNORE INTO wallet_transactions (user_id, amount, type, ref_type, ref_id, note)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(userId, cents, type, refType, refId, note);
    if (result.changes === 0) {
      return { ok: true, duplicate: true, balance: current };
    }
    return { ok: true, duplicate: false, balance: current + cents };
  });
}

function credit(userId, opts) {
  const amount = Math.abs(Math.trunc(Number(opts.amount)));
  return postTransaction({ ...opts, userId, amount });
}

function debit(userId, opts) {
  const amount = -Math.abs(Math.trunc(Number(opts.amount)));
  return postTransaction({ ...opts, userId, amount });
}

// ---------- 用户分组 / 邀请 ----------

function randomInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars.charAt(crypto.randomInt(chars.length));
  return code;
}

function ensureProfile(userId) {
  let profile = db.prepare('SELECT * FROM user_profiles WHERE user_id = ?').get(userId);
  if (!profile) {
    db.prepare(`INSERT INTO user_profiles (user_id, group_id, invite_code) VALUES (?, 1, ?)`)
      .run(userId, randomInviteCode());
    profile = db.prepare('SELECT * FROM user_profiles WHERE user_id = ?').get(userId);
  }
  return profile;
}

function bindInvite(userId, inviteCode) {
  if (!inviteCode) throw new Error('邀请码不能为空');
  return withTransaction(() => {
    const profile = ensureProfile(userId);
    if (profile.invited_by) throw new Error('你已经绑定过邀请人');
    const inviter = db.prepare('SELECT user_id FROM user_profiles WHERE invite_code = ?').get(String(inviteCode).toUpperCase());
    if (!inviter) throw new Error('邀请码无效');
    if (inviter.user_id === userId) throw new Error('不能邀请自己');
    db.prepare('UPDATE user_profiles SET invited_by = ? WHERE user_id = ?').run(inviter.user_id, userId);
    return { inviterId: inviter.user_id };
  });
}

function getProfile(userId) {
  const profile = ensureProfile(userId);
  const group = db.prepare('SELECT * FROM user_groups WHERE id = ?').get(profile.group_id) ||
    db.prepare('SELECT * FROM user_groups WHERE id = 1').get();
  return { ...profile, group };
}

function listGroups() {
  return db.prepare('SELECT * FROM user_groups ORDER BY priority DESC, id ASC').all();
}

function createGroup({ code, name, discountBps, monthlyQuota, priority }) {
  const bps = Number(discountBps);
  if (!code || !name || !Number.isInteger(bps) || bps < 0 || bps > 10000) {
    throw new Error('分组参数无效：折扣必须是 0-10000 的整数（万分之）');
  }
  return db.prepare(`
    INSERT INTO user_groups (code, name, discount_bps, monthly_quota, priority)
    VALUES (?, ?, ?, ?, ?)
  `).run(code, name, bps, Math.max(0, Number(monthlyQuota) || 0), Number(priority) || 0);
}

function assignGroup(userId, groupId) {
  const group = db.prepare('SELECT id FROM user_groups WHERE id = ?').get(groupId);
  if (!group) throw new Error('分组不存在');
  ensureProfile(userId);
  return db.prepare('UPDATE user_profiles SET group_id = ? WHERE user_id = ?').run(groupId, userId);
}

// ---------- 套餐与订阅 ----------

function listPlans(activeOnly = true) {
  return db.prepare(`SELECT * FROM plans ${activeOnly ? 'WHERE status = \'active\'' : ''} ORDER BY price_cents ASC`).all();
}

function createPlan({ code, name, kind, durationDays, quota, priceCents }) {
  if (!code || !name || !['subscription', 'package'].includes(kind)) {
    throw new Error('套餐参数无效：kind 必须是 subscription 或 package');
  }
  const price = Math.trunc(Number(priceCents));
  if (!Number.isInteger(price) || price < 0) throw new Error('价格必须是非负整数（分）');
  return db.prepare(`
    INSERT INTO plans (code, name, kind, duration_days, quota, price_cents)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(code, name, kind, Math.max(0, Number(durationDays) || 0),
    Math.max(0, Number(quota) || 0), price);
}

function getPlanByCode(code) {
  return db.prepare('SELECT * FROM plans WHERE code = ? AND status = ?').get(code, 'active') || null;
}

function getActiveSubscription(userId) {
  return db.prepare(`
    SELECT s.*, p.name AS plan_name, p.code AS plan_code
    FROM subscriptions s LEFT JOIN plans p ON p.id = s.plan_id
    WHERE s.user_id = ? AND s.status = 'active' AND s.expires_at > ?
    ORDER BY s.expires_at DESC LIMIT 1
  `).get(userId, now()) || null;
}

function listSubscriptions(userId) {
  return db.prepare(`
    SELECT s.*, p.name AS plan_name, p.code AS plan_code
    FROM subscriptions s LEFT JOIN plans p ON p.id = s.plan_id
    WHERE s.user_id = ? ORDER BY s.id DESC LIMIT 50
  `).all(userId);
}

// 计算实付金额：分组折扣 → 优惠券折扣。
function calculatePrice(plan, group, coupon) {
  let cents = plan.price_cents;
  const bps = group?.discount_bps ?? 10000;
  cents = Math.floor(cents * bps / 10000);
  let discount = 0;
  if (coupon) {
    if (coupon.type === 'fixed') discount = Math.min(coupon.value, cents);
    else discount = Math.floor(cents * Math.min(100, Math.max(0, coupon.value)) / 100);
  }
  return { finalCents: Math.max(0, cents - discount), discountCents: discount, groupCents: cents };
}

function validateCoupon(code, amountCents, userId) {
  if (!code) return null;
  const coupon = db.prepare('SELECT * FROM coupons WHERE code = ? AND status = ?')
    .get(String(code).toUpperCase(), 'active');
  if (!coupon) throw new Error('优惠券不存在或已停用');
  if (coupon.expires_at && coupon.expires_at < now()) throw new Error('优惠券已过期');
  if (coupon.max_uses > 0 && coupon.used_count >= coupon.max_uses) throw new Error('优惠券已被领完');
  if (amountCents < coupon.min_spend_cents) throw new Error(`满 ${coupon.min_spend_cents / 100} 元可用`);
  const used = db.prepare('SELECT id FROM coupon_uses WHERE coupon_id = ? AND user_id = ?')
    .get(coupon.id, userId);
  if (used) throw new Error('该优惠券你已经使用过');
  return coupon;
}

// 订阅购买：余额支付，事务内扣款 + 建订阅 + 核销优惠券。
function subscribe(userId, planCode, { couponCode = null } = {}) {
  const plan = getPlanByCode(planCode);
  if (!plan) throw new Error('套餐不存在或已下架');
  return withTransaction(() => {
    const profile = getProfile(userId);
    const coupon = validateCoupon(couponCode, calculatePrice(plan, profile.group, null).groupCents, userId);
    const price = calculatePrice(plan, profile.group, coupon);
    const balance = getBalance(userId);
    if (balance < price.finalCents) {
      throw new Error(`余额不足：需要 ${(price.finalCents / 100).toFixed(2)} 元，当前 ${(balance / 100).toFixed(2)} 元`);
    }
    const refId = `plan-${crypto.randomUUID()}`;
    postTransaction({
      userId, amount: -price.finalCents, type: 'subscription',
      refType: 'plan', refId, note: `购买套餐 ${plan.name}`
    });
    const startsAt = now();
    const duration = plan.kind === 'subscription' ? Math.max(1, plan.duration_days) : 30;
    const expiresAt = now(new Date(Date.now() + duration * 86400_000));
    const result = db.prepare(`
      INSERT INTO subscriptions (user_id, plan_id, starts_at, expires_at, quota, status)
      VALUES (?, ?, ?, ?, ?, 'active')
    `).run(userId, plan.id, startsAt, expiresAt, plan.quota);
    if (coupon) {
      db.prepare(`
        INSERT INTO coupon_uses (coupon_id, user_id, ref_id, discount_cents)
        VALUES (?, ?, ?, ?)
      `).run(coupon.id, userId, `sub-${result.lastInsertRowid}`, price.discountCents);
      db.prepare('UPDATE coupons SET used_count = used_count + 1 WHERE id = ?').run(coupon.id);
    }
    return {
      subscriptionId: result.lastInsertRowid,
      planCode: plan.code,
      planName: plan.name,
      kind: plan.kind,
      quota: plan.quota,
      paidCents: price.finalCents,
      discountCents: price.discountCents,
      startsAt,
      expiresAt
    };
  });
}

// 过期订阅批量置为 expired，返回受影响记录（供通知队列消费）。
function expireSubscriptions() {
  return withTransaction(() => {
    const stale = db.prepare(`
      SELECT id, user_id, plan_id FROM subscriptions
      WHERE status = 'active' AND expires_at <= ?
    `).all(now());
    const stmt = db.prepare(`UPDATE subscriptions SET status = 'expired' WHERE id = ?`);
    for (const sub of stale) stmt.run(sub.id);
    return stale;
  });
}

// ---------- 邀请返佣 ----------

function recordReferralReward(inviteeId, orderId, rewardCents) {
  const reward = Math.max(0, Math.trunc(Number(rewardCents)));
  if (!reward) return { skipped: true };
  return withTransaction(() => {
    const profile = db.prepare('SELECT invited_by FROM user_profiles WHERE user_id = ?').get(inviteeId);
    if (!profile?.invited_by) return { skipped: true };
    const inserted = db.prepare(`
      INSERT OR IGNORE INTO referrals (inviter_id, invitee_id, order_id, reward_cents)
      VALUES (?, ?, ?, ?)
    `).run(profile.invited_by, inviteeId, orderId, reward);
    if (inserted.changes === 0) return { skipped: true, duplicate: true };
    postTransaction({
      userId: profile.invited_by, amount: reward, type: 'referral',
      refType: 'order', refId: orderId, note: `邀请返佣（订单 ${orderId}）`
    });
    return { inviterId: profile.invited_by, rewardCents: reward };
  });
}

function listReferrals(userId) {
  return db.prepare(`
    SELECT r.id, r.order_id, r.reward_cents, r.created_at, u.username AS invitee
    FROM referrals r LEFT JOIN users u ON u.id = r.invitee_id
    WHERE r.inviter_id = ? ORDER BY r.id DESC LIMIT 100
  `).all(userId);
}

// ---------- 优惠券 ----------

function createCoupon({ code, type, value, minSpendCents, maxUses, expiresAt }) {
  if (!code || !['fixed', 'percent'].includes(type)) throw new Error('优惠券参数无效');
  const v = Math.trunc(Number(value));
  if (!Number.isInteger(v) || v <= 0) throw new Error('优惠值必须是正整数');
  if (type === 'percent' && v > 100) throw new Error('折扣不能超过 100%');
  return db.prepare(`
    INSERT INTO coupons (code, type, value, min_spend_cents, max_uses, expires_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(String(code).toUpperCase(), type, v, Math.max(0, Number(minSpendCents) || 0),
    Math.max(0, Number(maxUses) || 0), expiresAt || null);
}

function listCoupons() {
  return db.prepare('SELECT * FROM coupons ORDER BY id DESC LIMIT 100').all();
}

function previewCoupon(code, amountCents, userId) {
  const coupon = validateCoupon(code, Math.max(0, Number(amountCents) || 0), userId);
  if (!coupon) return null;
  const discount = coupon.type === 'fixed'
    ? Math.min(coupon.value, Number(amountCents) || 0)
    : Math.floor((Number(amountCents) || 0) * coupon.value / 100);
  return { code: coupon.code, type: coupon.type, discountCents: discount, minSpendCents: coupon.min_spend_cents };
}

// ---------- 用量与成本 ----------

function recordUsage({ userId, orderId, model, promptTokens, completionTokens, costCents }) {
  const cost = Math.trunc(Number(costCents));
  if (!Number.isInteger(cost) || cost < 0) throw new Error('成本必须是非负整数（分）');
  return db.prepare(`
    INSERT INTO usage_records (user_id, order_id, model, prompt_tokens, completion_tokens, cost_cents)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(userId || null, orderId || null, model || 'unknown',
    Math.max(0, Number(promptTokens) || 0), Math.max(0, Number(completionTokens) || 0), cost);
}

// 按日聚合成本，供毛利看板与 redeem.db 的收入合并。
function getDailyCost(days = 7) {
  return db.prepare(`
    SELECT substr(created_at, 1, 10) AS date,
      COUNT(*) AS requests,
      SUM(prompt_tokens + completion_tokens) AS tokens,
      SUM(cost_cents) AS cost_cents
    FROM usage_records
    WHERE created_at >= datetime('now', ?)
    GROUP BY date ORDER BY date ASC
  `).all(`-${Math.max(1, Math.min(days, 90))} days`);
}

function getUsageByUser(userId, limit = 50) {
  return db.prepare(`
    SELECT model, prompt_tokens, completion_tokens, cost_cents, created_at
    FROM usage_records WHERE user_id = ? ORDER BY id DESC LIMIT ?
  `).all(userId, Math.max(1, Math.min(limit, 200)));
}

// ---------- 通知队列 ----------

function queueNotification({ userId, channel = 'log', event, recipient = null, payload = null }) {
  return db.prepare(`
    INSERT INTO notifications (user_id, channel, event, recipient, payload)
    VALUES (?, ?, ?, ?, ?)
  `).run(userId || null, channel, event, recipient,
    payload ? JSON.stringify(payload) : null);
}

function listPendingNotifications(limit = 50) {
  return db.prepare(`
    SELECT * FROM notifications WHERE status = 'pending' ORDER BY id ASC LIMIT ?
  `).all(Math.max(1, Math.min(limit, 200)));
}

function updateNotification(id, status, error = null) {
  return db.prepare('UPDATE notifications SET status = ?, error = ? WHERE id = ?')
    .run(status, error ? String(error).slice(0, 500) : null, id);
}

function listNotifications(userId, limit = 50) {
  return db.prepare(`
    SELECT id, channel, event, status, payload, created_at
    FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?
  `).all(userId, Math.max(1, Math.min(limit, 200)));
}

module.exports = {
  db,
  initCommerceDatabase,
  now,
  withTransaction,
  getBalance,
  listTransactions,
  postTransaction,
  credit,
  debit,
  ensureProfile,
  bindInvite,
  getProfile,
  listGroups,
  createGroup,
  assignGroup,
  listPlans,
  createPlan,
  getPlanByCode,
  getActiveSubscription,
  listSubscriptions,
  calculatePrice,
  validateCoupon,
  subscribe,
  expireSubscriptions,
  recordReferralReward,
  listReferrals,
  createCoupon,
  listCoupons,
  previewCoupon,
  recordUsage,
  getDailyCost,
  getUsageByUser,
  queueNotification,
  listPendingNotifications,
  updateNotification,
  listNotifications
};

'use strict';

// 商务域服务层：把「订单完成 / 邀请绑定 / 订阅过期」等事件编排成资金与通知动作。
// 设计要点：
//   - 订单成功结算返佣（仅一级），重复结算由 referrals.order_id UNIQUE 兜底。
//   - 订阅需要用余额兑换，避免引入真实支付通道。
//   - 通知只入队，由 notifier 定期 flush，避免网络问题阻塞主流程。

const cdb = require('./commerce-db');

const REFERRAL_REWARD_CENTS = Math.max(0, Number(process.env.REFERRAL_REWARD_CENTS) || 100);

function notifyUser(userId, event, payload) {
  if (!userId) return;
  try { cdb.queueNotification({ userId, event, channel: 'log', payload }); }
  catch (error) { console.error('[commerce] 通知入队失败:', error.message); }
}

// 订单完成时给邀请人发返佣（一级），并给下单用户入队通知。
function settleCompletedOrder(order) {
  if (!order || order.status !== 'completed') return { skipped: true };
  notifyUser(order.user_id, 'order_completed', { detail: order.order_id });
  if (!order.user_id) return { skipped: true, reason: '订单无归属用户' };
  try {
    const reward = cdb.recordReferralReward(order.user_id, order.order_id, REFERRAL_REWARD_CENTS);
    if (!reward.skipped) {
      notifyUser(reward.inviterId, 'referral_reward', { detail: `${reward.rewardCents / 100} 元` });
    }
    return { reward };
  } catch (error) {
    console.error('[commerce] 返佣结算失败:', error.message);
    return { error: error.message };
  }
}

function settleFailedOrder(order) {
  if (!order) return;
  notifyUser(order.user_id, 'order_failed', { detail: order.error_message || order.order_id });
}

// 包装 db.updateOrderStatus，在订单进入终态后触发商务结算。
// 与 auto-issue 的包装可共存：各自只包装一次，按调用顺序串联。
function wireCommerceSettlement(db) {
  if (db.__commerceSettlementWired) return false;
  const original = db.updateOrderStatus.bind(db);
  db.updateOrderStatus = (orderId, status, errorMessage, actor) => {
    const result = original(orderId, status, errorMessage, actor);
    const order = db.getOrder(orderId);
    if (status === 'completed') settleCompletedOrder(order);
    if (status === 'failed') settleFailedOrder(order);
    return result;
  };
  db.__commerceSettlementWired = true;
  return true;
}

// 启动时/定期：把过期订阅置为 expired 并入队通知。
function expireSubscriptions() {
  const expired = cdb.expireSubscriptions();
  for (const sub of expired) {
    notifyUser(sub.user_id, 'subscription_expired', { detail: `订阅 #${sub.id} 已到期` });
  }
  return expired.length;
}

// 余额退款：仅允许失败/退卡订单，按订单维度幂等。
// 关键安全点：把卡密标记为 credited（不可再用），防止「既退钱又留卡」双重得利。
function refundToBalance({ db, orderId, userId, actor = 'user' }) {
  const order = db.getOrder(orderId);
  if (!order) throw new Error('订单不存在');
  const isOwner = order.user_id && order.user_id === userId;
  if (!isOwner && actor !== 'admin') throw new Error('无权对该订单退款');
  if (!order.user_id) throw new Error('游客订单无归属账户，无法退到余额');
  if (!['failed', 'refunded'].includes(order.status)) {
    throw new Error('仅失败或已退卡的订单可申请退余额');
  }
  const priceCents = Math.round(Number(order.price || 0) * 100);
  if (priceCents <= 0) throw new Error('订单金额无效，无法退款');

  return cdb.withTransaction(() => {
    // 幂等：同一订单只能退一次
    const prior = cdb.db.prepare(`SELECT * FROM refunds WHERE order_id = ?`).get(orderId);
    if (prior) return { duplicate: true, amountCents: prior.amount_cents, balance: cdb.getBalance(order.user_id) };

    // 先写 commerce 侧（在事务内），最后再改 redeem.db 卡密；
    // 若卡密已被占用导致 UPDATE 失败，抛出异常 → commerce 事务回滚，杜绝「钱退了卡还在」。
    const credited = cdb.credit(order.user_id, {
      amount: priceCents, type: 'refund', refType: 'order', refId: orderId,
      note: `订单 ${orderId} 退款到余额`
    });
    cdb.db.prepare(`
      INSERT INTO refunds (order_id, user_id, amount_cents, actor) VALUES (?, ?, ?, ?)
    `).run(orderId, order.user_id, priceCents, actor);

    // 卡密必须仍处于 unused（退款后状态），成功后标记 credited 使其不可再兑换
    const codeResult = db.db.prepare(`
      UPDATE redeem_codes SET status = 'credited', used_at = datetime('now')
      WHERE id = ? AND code = ? AND status = 'unused'
    `).run(order.code_id, order.code);
    if (codeResult.changes !== 1) {
      throw new Error('卡密状态不允许退款（可能已被其他订单占用）');
    }

    notifyUser(order.user_id, 'refund_to_balance', { detail: `${priceCents / 100} 元` });
    return { duplicate: false, amountCents: priceCents, balance: credited.balance };
  });
}

// 退款台账 + 订阅开通时初始化所需的表（独立于 commerce-db 的基础表）
function ensureExtraTables() {
  cdb.db.exec(`
    CREATE TABLE IF NOT EXISTS refunds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id VARCHAR(36) UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL,
      actor VARCHAR(20) DEFAULT 'user',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

// 种子套餐：用余额兑换，避免依赖真实支付通道；管理员可在后台改价/上下架。
function seedPlans() {
  const presets = [
    { code: 'BAL-10', name: '余额充值券 10 元', kind: 'package', quota: 0, price: 1000 },
    { code: 'BAL-50', name: '余额充值券 50 元', kind: 'package', quota: 0, price: 5000 },
    { code: 'PRO-M', name: 'Pro 月度订阅', kind: 'subscription', duration: 30, quota: 0, price: 9900 }
  ];
  for (const p of presets) {
    if (cdb.db.prepare('SELECT id FROM plans WHERE code = ?').get(p.code)) continue;
    cdb.createPlan({
      code: p.code, name: p.name, kind: p.kind,
      durationDays: p.duration || 0, quota: p.quota, priceCents: p.price
    });
  }
}

// 毛利看板：收入来自订单（redeem.db），成本来自用量（commerce.db），按日期对齐。
// dbHandle 可注入，便于测试隔离（默认用主 db）。
function getMargins(days = 7, dbHandle = null) {
  const db = dbHandle || require('../db');
  const income = db.getDailyStats(days);
  const costs = cdb.getDailyCost(days);
  const map = new Map(income.map((row) => [row.date, { ...row, cost_cents: 0, tokens: 0, requests: 0 }]));
  for (const row of costs) {
    const entry = map.get(row.date) || {
      date: row.date, total_orders: 0, success_orders: 0, failed_orders: 0, total_amount: 0
    };
    entry.cost_cents = row.cost_cents;
    entry.tokens = row.tokens;
    entry.requests = row.requests;
    map.set(row.date, entry);
  }
  return [...map.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((row) => ({
      ...row,
      revenue_cents: Math.round(Number(row.total_amount) * 100),
      gross_cents: Math.round(Number(row.total_amount) * 100) - row.cost_cents
    }));
}

function initCommerce(db) {
  cdb.initCommerceDatabase();
  ensureExtraTables();
  seedPlans();
  wireCommerceSettlement(db);
  expireSubscriptions();
}

module.exports = {
  initCommerce,
  settleCompletedOrder,
  settleFailedOrder,
  wireCommerceSettlement,
  expireSubscriptions,
  refundToBalance,
  getMargins,
  notifyUser
};

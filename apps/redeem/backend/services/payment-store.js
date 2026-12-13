'use strict';

// 支付订单账本：独立 payment.db，不与 redeem.db / commerce.db 混用。
// 安全要点：
//   - out_trade_no 由服务端生成并唯一，回调只能引用已存在的订单。
//   - 金额以服务端订单为准；回调携带的 total_amount 仅用于校验，不用于入账。
//   - 入账幂等：wallet 的 credit 用 refId = out_trade_no，重复回调不会重复到账。
//   - 状态机只允许合法流转，防止已退款订单被迟到的通知重新标记成功。

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const dbPath = process.env.PAYMENT_DB_PATH ||
  path.join(__dirname, '../../../data/payment.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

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
    CREATE TABLE IF NOT EXISTS payment_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      out_trade_no VARCHAR(64) UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL,
      subject VARCHAR(200) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      provider VARCHAR(20) NOT NULL DEFAULT 'alipay',
      trade_no VARCHAR(64),
      qr_code TEXT,
      error_message TEXT,
      paid_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_payment_user ON payment_orders(user_id, id DESC);

    CREATE TABLE IF NOT EXISTS payment_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      out_trade_no VARCHAR(64) NOT NULL,
      from_status VARCHAR(20),
      to_status VARCHAR(20) NOT NULL,
      reason TEXT,
      actor VARCHAR(30) DEFAULT 'system',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_payment_events_order ON payment_events(out_trade_no, id);

    CREATE TABLE IF NOT EXISTS payment_refunds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      out_trade_no VARCHAR(64) NOT NULL,
      refund_amount_cents INTEGER NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      reason TEXT,
      operator_id INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

// 合法状态流转：pending → paid / closed；paid → refunded。重复的同状态通知视为幂等。
const TRANSITIONS = {
  pending: ['pending', 'paid', 'closed'],
  paid: ['paid', 'refunded'],
  closed: ['closed'],
  refunded: ['refunded']
};

function newOutTradeNo() {
  // 32 位大写十六进制，带前缀，便于人肉识别与日志检索。
  return `BP${Date.now().toString(16).toUpperCase()}${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
}

function createOrder({ userId, amountCents, subject }) {
  const cents = Math.trunc(Number(amountCents));
  if (!Number.isInteger(cents) || cents <= 0) throw new Error('支付金额必须是正整数（分）');
  if (!subject) throw new Error('缺少商品名称');
  const outTradeNo = newOutTradeNo();
  return withTransaction(() => {
    db.prepare(`
      INSERT INTO payment_orders (out_trade_no, user_id, amount_cents, subject)
      VALUES (?, ?, ?, ?)
    `).run(outTradeNo, userId, cents, String(subject).slice(0, 200));
    recordEvent(outTradeNo, null, 'pending', '创建支付单', 'user');
    return getOrder(outTradeNo);
  });
}

function getOrder(outTradeNo) {
  return db.prepare('SELECT * FROM payment_orders WHERE out_trade_no = ?').get(outTradeNo) || null;
}

function getOrderForUser(outTradeNo, userId, isAdmin = false) {
  const order = getOrder(outTradeNo);
  if (!order) return null;
  if (!isAdmin && order.user_id !== userId) return null;
  return order;
}

function listOrders(userId, limit = 50, offset = 0, isAdmin = false) {
  const safeLimit = Math.max(1, Math.min(parseInt(limit, 10) || 50, 200));
  const safeOffset = Math.max(0, parseInt(offset, 10) || 0);
  if (isAdmin) {
    return db.prepare(`SELECT * FROM payment_orders ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(safeLimit, safeOffset);
  }
  return db.prepare(`SELECT * FROM payment_orders WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(userId, safeLimit, safeOffset);
}

function recordEvent(outTradeNo, from, to, reason, actor) {
  db.prepare(`
    INSERT INTO payment_events (out_trade_no, from_status, to_status, reason, actor)
    VALUES (?, ?, ?, ?, ?)
  `).run(outTradeNo, from, to, reason || null, actor || 'system');
}

function setQrCode(outTradeNo, qrCode) {
  return db.prepare(`
    UPDATE payment_orders SET qr_code = ?, updated_at = datetime('now') WHERE out_trade_no = ?
  `).run(qrCode, outTradeNo);
}

// 标记成功：只接受 pending → paid；已 paid 返回 duplicate=true（幂等）。
function markPaid({ outTradeNo, tradeNo, actor = 'alipay-notify', reason = '支付成功' }) {
  return withTransaction(() => {
    const order = getOrder(outTradeNo);
    if (!order) throw new Error('支付单不存在');
    if (order.status === 'paid' || order.status === 'refunded') {
      return { duplicate: true, order };
    }
    if (!(TRANSITIONS[order.status] || []).includes('paid')) {
      throw new Error(`非法状态流转: ${order.status} -> paid`);
    }
    db.prepare(`
      UPDATE payment_orders
      SET status='paid', trade_no=?, paid_at=datetime('now'), updated_at=datetime('now')
      WHERE out_trade_no=?
    `).run(tradeNo || order.trade_no, outTradeNo);
    recordEvent(outTradeNo, order.status, 'paid', reason, actor);
    return { duplicate: false, order: getOrder(outTradeNo) };
  });
}

function markClosed(outTradeNo, reason, actor = 'system') {
  return withTransaction(() => {
    const order = getOrder(outTradeNo);
    if (!order) throw new Error('支付单不存在');
    if (order.status === 'paid') throw new Error('已支付订单不能关闭');
    if (order.status === 'closed') return { duplicate: true, order };
    db.prepare(`UPDATE payment_orders SET status='closed', error_message=?, updated_at=datetime('now') WHERE out_trade_no=?`)
      .run(String(reason || '').slice(0, 500), outTradeNo);
    recordEvent(outTradeNo, order.status, 'closed', reason, actor);
    return { duplicate: false, order: getOrder(outTradeNo) };
  });
}

function createRefund({ outTradeNo, amountCents, reason, operatorId }) {
  const cents = Math.trunc(Number(amountCents));
  if (!Number.isInteger(cents) || cents <= 0) throw new Error('退款金额必须是正整数（分）');
  return withTransaction(() => {
    const order = getOrder(outTradeNo);
    if (!order || order.status !== 'paid') throw new Error('仅已支付订单可退款');
    if (cents > order.amount_cents) throw new Error('退款金额不能超过支付金额');
    const existing = db.prepare('SELECT id FROM payment_refunds WHERE out_trade_no = ?').get(outTradeNo);
    if (existing) throw new Error('该订单已有退款记录');
    db.prepare(`
      INSERT INTO payment_refunds (out_trade_no, refund_amount_cents, reason, operator_id)
      VALUES (?, ?, ?, ?)
    `).run(outTradeNo, cents, reason || null, operatorId || null);
    return db.prepare('SELECT * FROM payment_refunds WHERE out_trade_no = ?').get(outTradeNo);
  });
}

function markRefunded(outTradeNo, actor = 'admin') {
  return withTransaction(() => {
    const order = getOrder(outTradeNo);
    if (!order || order.status !== 'paid') throw new Error('仅已支付订单可标记退款');
    db.prepare(`UPDATE payment_orders SET status='refunded', updated_at=datetime('now') WHERE out_trade_no=?`)
      .run(outTradeNo);
    recordEvent(outTradeNo, 'paid', 'refunded', '退款完成', actor);
    db.prepare(`UPDATE payment_refunds SET status='success' WHERE out_trade_no=?`).run(outTradeNo);
    return getOrder(outTradeNo);
  });
}

function getEvents(outTradeNo) {
  return db.prepare(`
    SELECT from_status, to_status, reason, actor, created_at
    FROM payment_events WHERE out_trade_no = ? ORDER BY id ASC
  `).all(outTradeNo);
}

function listRefunds(limit = 100) {
  return db.prepare(`SELECT * FROM payment_refunds ORDER BY id DESC LIMIT ?`)
    .all(Math.max(1, Math.min(limit, 200)));
}

module.exports = {
  db, initDatabase, withTransaction, now,
  newOutTradeNo, createOrder, getOrder, getOrderForUser, listOrders,
  setQrCode, markPaid, markClosed, createRefund, markRefunded,
  getEvents, listRefunds, TRANSITIONS
};

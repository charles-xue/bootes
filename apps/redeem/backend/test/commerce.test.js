'use strict';

// 商务域测试：钱包幂等/余额不足、邀请返佣仅一级、订阅余额兑换、退款到余额防双重得利。
// 用独立 DB_PATH，避免污染主库与并行会话的测试。

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const os = require('os');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-commerce-'));
process.env.COMMERCE_DB_PATH = path.join(tmp, 'commerce.db');
process.env.REFERRAL_REWARD_CENTS = '100';

const cdb = require('../services/commerce-db');
const commerce = require('../services/commerce');
cdb.initCommerceDatabase();
commerce.initCommerce({
  ...require('../db'),
  __commerceSettlementWired: false
});

// 隔离的假主库：提供 getOrder + 原始 db 句柄，验证退款时卡密被标记 credited。
function makeFakeMainDb(overrides = {}) {
  const fresh = new DatabaseSync(':memory:');
  fresh.exec(`
    CREATE TABLE redeem_codes (id INTEGER PRIMARY KEY, code TEXT, status TEXT, used_at DATETIME, price REAL);
  `);
  fresh.prepare(`INSERT INTO redeem_codes (id, code, status, price) VALUES (1, 'CODE123', 'unused', 12.5)`).run();
  return {
    db: fresh,
    getOrder: () => ({
      order_id: 'order-1', code_id: 1, code: 'CODE123', price: 12.5,
      status: 'refunded', user_id: overrides.userId ?? 10, error_message: '失败'
    })
  };
}

// 商务库自身不依赖 users 表；测试里建一张仅供归引用例关联展示。
cdb.db.exec(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, username TEXT)`);
function freshUser(email) {
  const id = Math.floor(Math.random() * 1_000_000);
  cdb.db.prepare('INSERT INTO users (id, email) VALUES (?, ?)').run(id, email);
  return id;
}

test('钱包：credit 幂等，重复 refId 不重复入账', () => {
  const userId = freshUser('wallet@test.local');
  const first = cdb.credit(userId, { amount: 1000, type: 'admin_adjust', refId: 'adj-1' });
  const second = cdb.credit(userId, { amount: 1000, type: 'admin_adjust', refId: 'adj-1' });
  assert.equal(second.duplicate, true);
  assert.equal(second.balance, first.balance);
  assert.equal(cdb.getBalance(userId), 1000);
});

test('钱包：余额不足时 debit 抛错且不产生负余额', () => {
  const userId = freshUser('poor@test.local');
  assert.throws(() => cdb.debit(userId, { amount: 500, type: 'purchase', refId: 'p-1' }), /余额不足/);
  assert.equal(cdb.getBalance(userId), 0);
});

test('邀请：一级返佣只结算一次，自邀被拒', () => {
  const inviter = freshUser('inviter@test.local');
  const invitee = freshUser('invitee@test.local');
  const code = cdb.ensureProfile(inviter).invite_code;
  assert.throws(() => cdb.bindInvite(inviter, code), /不能邀请自己/);
  cdb.bindInvite(invitee, code);
  const before = cdb.getBalance(inviter);
  commerce.settleCompletedOrder({ order_id: 'ref-order-1', status: 'completed', user_id: invitee });
  commerce.settleCompletedOrder({ order_id: 'ref-order-1', status: 'completed', user_id: invitee });
  assert.equal(cdb.getBalance(inviter) - before, 100);
});

test('订阅：用余额兑换套餐，余额扣减且订阅生效', () => {
  const userId = freshUser('sub@test.local');
  cdb.credit(userId, { amount: 20000, type: 'admin_adjust', refId: 'seed-sub' });
  const result = cdb.subscribe(userId, 'BAL-10');
  assert.equal(result.paidCents, 1000);
  assert.equal(cdb.getBalance(userId), 19000);
  assert.ok(cdb.getActiveSubscription(userId));
});

test('订阅：余额不足无法兑换', () => {
  const userId = freshUser('nosub@test.local');
  assert.throws(() => cdb.subscribe(userId, 'PRO-M'), /余额不足/);
  assert.equal(cdb.getActiveSubscription(userId), null);
});

test('优惠券：首单折扣生效且不可重复使用', () => {
  const userId = freshUser('coupon@test.local');
  cdb.credit(userId, { amount: 20000, type: 'admin_adjust', refId: 'seed-coupon' });
  cdb.createCoupon({ code: 'FIRST10', type: 'fixed', value: 500, minSpendCents: 0 });
  const first = cdb.subscribe(userId, 'BAL-10', { couponCode: 'FIRST10' });
  assert.equal(first.discountCents, 500);
  assert.equal(first.paidCents, 500);
  assert.throws(() => cdb.subscribe(userId, 'BAL-10', { couponCode: 'FIRST10' }), /已经使用过/);
});

test('退款到余额：卡密标记 credited，重复调用不重复到账', () => {
  const userId = 10;
  const fakeDb = makeFakeMainDb({ userId });
  const first = commerce.refundToBalance({ db: fakeDb, orderId: 'order-1', userId });
  assert.equal(first.duplicate, false);
  assert.equal(first.amountCents, 1250);
  assert.equal(cdb.getBalance(userId), 1250);
  const code = fakeDb.db.prepare('SELECT status FROM redeem_codes WHERE id = 1').get();
  assert.equal(code.status, 'credited');
  const second = commerce.refundToBalance({ db: fakeDb, orderId: 'order-1', userId });
  assert.equal(second.duplicate, true);
  assert.equal(cdb.getBalance(userId), 1250);
});

test('退款到余额：非归属用户被拒绝', () => {
  const fakeDb = makeFakeMainDb({ userId: 10 });
  assert.throws(
    () => commerce.refundToBalance({ db: fakeDb, orderId: 'order-2', userId: 999 }),
    /无权/
  );
});

test('毛利看板：成本与收入按日期对齐', () => {
  cdb.recordUsage({ userId: 1, model: 'gpt-4o', promptTokens: 100, completionTokens: 50, costCents: 12 });
  const fakeStats = { getDailyStats: () => [{ date: cdb.now().slice(0, 10), total_orders: 1, success_orders: 1, failed_orders: 0, total_amount: 1.5 }] };
  const rows = commerce.getMargins(7, fakeStats);
  const today = rows.find((r) => r.date === cdb.now().slice(0, 10));
  assert.ok(today);
  assert.equal(today.revenue_cents, 150);
  assert.equal(today.cost_cents, 12);
  assert.equal(today.gross_cents, 138);
});

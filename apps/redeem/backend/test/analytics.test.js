'use strict';

// 忒修斯式迭代新增能力测试：统计聚合 / 审计日志 / 幂等 / 通道熔断 / 健康快照

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const dbPath = path.join(os.tmpdir(), `bootes-analytics-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbPath;
process.env.SESSION_SECRET = 'analytics-test-secret-' + process.pid;
process.env.CHANNEL_CIRCUIT_THRESHOLD = '3';

const db = require('../db');
db.initDatabase();

function makeCode() {
  return db.generateCodes(1, 'chatgpt', 'ChatGPT Plus', 168)[0].code;
}

test('订单状态流转写入审计日志，含 actor', () => {
  const orderId = db.createOrder({ code: makeCode(), session: '{}', email: 'a@example.com' }).orderId;
  db.updateOrderStatus(orderId, 'completed', null, 'unit');
  const events = db.getOrderEvents(orderId);
  assert.ok(events.length >= 1);
  assert.equal(events[0].from_status, 'processing');
  assert.equal(events[0].to_status, 'completed');
  assert.equal(events[0].actor, 'unit');
});

test('终态订单写入按日统计，趋势接口可读', () => {
  const before = db.getDailyStats(7).reduce((s, d) => s + d.total_orders, 0);
  const orderId = db.createOrder({ code: makeCode(), session: '{}', email: 'a@example.com' }).orderId;
  db.updateOrderStatus(orderId, 'completed');
  const rows = db.getDailyStats(7);
  const today = rows.find((d) => d.date === db.sqliteNow().slice(0, 10));
  assert.ok(today, '当天统计行应存在');
  assert.ok(today.success_orders >= 1);
  assert.ok(today.total_amount >= 168);
  const after = rows.reduce((s, d) => s + d.total_orders, 0);
  assert.equal(after, before + 1);
});

test('分产品聚合按 product_name 汇总', () => {
  db.createOrder({ code: makeCode(), session: '{}', email: 'a@example.com' });
  const products = db.getProductStats();
  const chatgpt = products.find((p) => p.name === 'ChatGPT Plus');
  assert.ok(chatgpt && chatgpt.orders >= 1);
});

test('幂等键：占用后再次获取失败，完成后可读取结果', () => {
  const key = 'idem-test-key-1';
  assert.equal(db.acquireIdempotency(key), true);
  assert.equal(db.acquireIdempotency(key), false);
  const payload = { success: true, data: { orderId: 'x' } };
  db.completeIdempotency(key, payload);
  const got = db.getIdempotency(key);
  assert.equal(got.status, 'done');
  assert.deepEqual(JSON.parse(got.result), payload);
});

test('幂等键清理失败后重获占用', () => {
  const key = 'idem-test-key-2';
  db.acquireIdempotency(key);
  db.failIdempotency(key);
  assert.equal(db.acquireIdempotency(key), true);
});

test('通道连续失败达阈值后熔断，健康池排除该通道', () => {
  const id = db.addChannel('flaky', 'mock', JSON.stringify({ mock_success: false })).lastInsertRowid;
  for (let i = 0; i < 3; i++) {
    db.recordChannelResult(id, false, '下游超时');
  }
  const health = db.getChannelHealth().find((c) => c.name === 'flaky');
  assert.equal(health.fail_count, 3);
  assert.ok(health.circuit_open_until, '应进入熔断冷却');
  const poolNames = db.getHealthyChannels().map((c) => c.name);
  assert.equal(poolNames.includes('flaky'), false, '熔断通道不应出现在健康池');

  // 成功后恢复
  db.recordChannelResult(id, true);
  const recovered = db.getChannelHealth().find((c) => c.name === 'flaky');
  assert.equal(recovered.fail_count, 0);
  assert.equal(recovered.circuit_open_until, null);
});

test('健康快照返回 DB / 积压 / 通道计数', () => {
  const snap = db.getHealthSnapshot();
  assert.equal(snap.db, 'ok');
  assert.equal(typeof snap.pendingOrders, 'number');
  assert.equal(typeof snap.activeChannels, 'number');
  assert.equal(typeof snap.healthyChannels, 'number');
  assert.ok(snap.uptimeSeconds >= 0);
});

test('僵尸订单回收：超时 processing 订单转 failed 并退卡', () => {
  const code = makeCode();
  const orderId = db.createOrder({ code, session: '{}', email: 'stale@example.com' }).orderId;
  // 人为把 created_at 调到 1 天前
  db.db.prepare(`UPDATE orders SET created_at = datetime('now', '-1 day') WHERE order_id = ?`).run(orderId);
  const before = db.getOrder(orderId).status;
  assert.equal(before, 'processing');
  const recovered = db.recoverStaleOrders(30);
  assert.ok(recovered >= 1);
  const after = db.getOrder(orderId).status;
  assert.equal(after, 'failed');
  assert.equal(db.verifyCode(code).code, code, '卡密应已退回可用');
  const events = db.getOrderEvents(orderId);
  assert.ok(events.some((e) => e.actor === 'recovery'), '应记录回收审计轨迹');
});

test('卡密生成参数校验拒绝非法 count/price', () => {
  assert.throws(() => db.generateCodes(0, 'x', 'y', 1), /数量/);
  assert.throws(() => db.generateCodes(1001, 'x', 'y', 1), /数量/);
  assert.throws(() => db.generateCodes(1, 'x', 'y', -5), /价格/);
  assert.throws(() => db.generateCodes(1, 'x', 'y', 'abc'), /价格/);
});

test('超长幂等键被归一化为 64 位摘要，行为一致', () => {
  const longKey = 'k'.repeat(500);
  assert.equal(db.acquireIdempotency(longKey), true);
  assert.equal(db.acquireIdempotency(longKey), false);
  const stored = db.db.prepare(`SELECT key FROM request_dedup`).all();
  assert.ok(stored.every((r) => r.key.length === 64), '所有幂等键应为 64 位摘要');
});

test.after(() => {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try { fs.unlinkSync(dbPath + suffix); } catch (error) { /* ignore */ }
  }
});

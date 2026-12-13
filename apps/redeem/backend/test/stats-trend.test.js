'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const st = require('../services/stats-trend');

const ORDERS = [
  { created_at: '2026-12-01T10:00:00Z', status: 'success', amount: 10, product_name: 'A', user_id: 1, channel: 'wx' },
  { created_at: '2026-12-01T11:00:00Z', status: 'failed', amount: 10, product_name: 'B', user_id: 2, channel: 'wx' },
  { created_at: '2026-12-02T10:00:00Z', status: 'success', amount: 20, product_name: 'A', user_id: 1, channel: 'ali' },
  { created_at: '2026-12-02T11:00:00Z', status: 'success', amount: 20, product_name: 'A', user_id: 3, channel: 'ali' },
  { created_at: '2026-12-03T10:00:00Z', status: 'success', amount: 5, product_name: 'C', user_id: 2, channel: 'wx' },
];

test('按日聚合并升序', () => {
  const rows = st.dailySeries(ORDERS);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].date, '2026-12-01');
  assert.equal(rows[0].orders, 2);
  assert.equal(rows[0].success, 1);
  assert.equal(rows[0].failed, 1);
  assert.equal(rows[0].successRate, 50);
  assert.equal(rows[2].date, '2026-12-03');
});

test('环比变化', () => {
  const rows = st.withDayOverDay(st.dailySeries(ORDERS));
  assert.equal(rows[0].changePct, 0);
  assert.equal(rows[1].prevOrders, 2);
  assert.equal(rows[1].changePct, 0);
  assert.equal(rows[2].prevOrders, 2);
  assert.equal(rows[2].changePct, -50);
});

test('按产品/用户/渠道聚合', () => {
  const products = st.breakdown(ORDERS, 'product');
  assert.equal(products[0].key, 'A');
  assert.equal(products[0].orders, 3);
  const users = st.breakdown(ORDERS, 'user');
  assert.equal(users[0].key, '1');
  assert.equal(users[0].orders, 2);
  const channels = st.breakdown(ORDERS, 'channel');
  assert.equal(channels[0].key, 'wx');
  assert.equal(channels[0].orders, 3);
});

test('analyzeTrend 总览', () => {
  const r = st.analyzeTrend(ORDERS);
  assert.equal(r.overall.totalOrders, 5);
  assert.equal(r.overall.successOrders, 4);
  assert.equal(r.overall.failedOrders, 1);
  assert.equal(r.overall.successRate, 80);
  assert.equal(r.overall.totalAmount, 65);
  assert.equal(r.overall.days, 3);
  assert.equal(r.overall.trend, 'down');
  assert.equal(r.daily.length, 3);
  assert.ok(r.products.length > 0 && r.users.length > 0);
});

test('状态别名识别', () => {
  assert.equal(st.isSuccess({ status: 'done' }), true);
  assert.equal(st.isSuccess({ state: '已兑换' }), true);
  assert.equal(st.isSuccess({ ok: true }), true);
  assert.equal(st.isSuccess({ status: 'pending' }), false);
});

test('金额容错与空输入', () => {
  const r = st.analyzeTrend(null);
  assert.equal(r.overall.totalOrders, 0);
  assert.equal(r.overall.successRate, 0);
  assert.equal(r.overall.trend, 'flat');
  const r2 = st.analyzeTrend([{ created_at: '2026-12-01', amount: 'bad', status: 'success' }]);
  assert.equal(r2.overall.totalAmount, 0);
  assert.equal(r2.overall.successOrders, 1);
});

test('无效日期跳过', () => {
  const rows = st.dailySeries([{ created_at: '', status: 'success' }, { created_at: '2026-12-05', status: 'success' }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].date, '2026-12-05');
});

test('topN 限制', () => {
  const many = [];
  for (let i = 0; i < 20; i++) {
    many.push({ created_at: '2026-12-01', status: 'success', product_name: `P${i}` });
  }
  const rows = st.breakdown(many, 'product', 5);
  assert.equal(rows.length, 5);
});

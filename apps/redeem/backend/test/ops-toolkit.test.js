'use strict';

// 运营工具箱 8 项纯函数单测（零 DB、零网络、隔离并行会话）。

const test = require('node:test');
const assert = require('node:assert/strict');
const ops = require('../services/ops-toolkit');

test('17 多上游智能路由：按分数选路并故障切换', () => {
  const channels = [
    { id: 'a', latencyMs: 200, successRate: 0.99, price: 1, capacity: 1000 },
    { id: 'b', latencyMs: 500, successRate: 0.95, price: 0.5, capacity: 1000 },
    { id: 'c', latencyMs: 100, successRate: 0.5, price: 1, capacity: 1000 },
  ];
  const r = ops.selectUpstream(channels, []);
  assert.equal(r.selected.id, 'a');
  assert.ok(r.fallback.length >= 1);
  const withFail = ops.selectUpstream(channels, ['a']);
  assert.notEqual(withFail.selected.id, 'a');
  const allFail = ops.selectUpstream(channels, ['a', 'b', 'c']);
  assert.equal(allFail.allFailed, true);
});

test('18 分销返佣码与等级返佣', () => {
  const code = ops.makeAffiliateCode('u123', 'salt');
  assert.match(code, /^AFF-/);
  assert.equal(ops.makeAffiliateCode('u123', 'salt'), code);
  assert.equal(ops.commission(100, 'gold').amount, 12);
  assert.equal(ops.commission(100, 'normal').rate, 0.05);
});

test('19 实时限流冻结与窗口重置', () => {
  let state = {};
  const now = 100000;
  for (let i = 0; i < 3; i++) {
    const r = ops.rateLimit(state, now + i, 2, 1000);
    state = r.state;
    if (i < 2) assert.equal(r.allowed, true);
    else assert.equal(r.frozen, true);
  }
  const later = ops.rateLimit(state, now + 2000, 2, 1000);
  assert.equal(later.allowed, true);
});

test('20 毛利看板聚合', () => {
  const rows = [
    { key: 'model:gpt-4', revenue: 100, cost: 60 },
    { key: 'model:gpt-4', revenue: 50, cost: 20 },
    { key: 'model:claude', revenue: 200, cost: 180 },
  ];
  const d = ops.marginDashboard(rows);
  assert.equal(d.totalRevenue, 350);
  assert.equal(d.totalCost, 260);
  assert.equal(d.totalProfit, 90);
  assert.equal(d.items[0].key, 'model:gpt-4');
  assert.ok(d.items[0].marginPct > d.items[1].marginPct);
});

test('37 开发者门户示例', () => {
  const p = ops.developerPortal('http://x', 'TOK');
  assert.ok(p.curlExample.includes('Authorization: Bearer TOK'));
  assert.ok(p.endpoints.length >= 3);
});

test('38 发票状态机与 CSV', () => {
  assert.equal(ops.invoiceStateMachine('pending', 'approved').ok, true);
  assert.equal(ops.invoiceStateMachine('issued', 'approved').ok, false);
  const csv = ops.invoicesCsv([{ id: 'i1', userId: 'u1', amount: 100, title: 'A,"B"', status: 'issued' }]);
  assert.ok(csv.includes('"A,""B"""'));
});

test('39 订阅套餐到期与续费提醒', () => {
  const now = Date.parse('2026-01-10T00:00:00Z');
  const expired = ops.subscriptionStatus('basic', '2025-01-01T00:00:00Z', now);
  assert.equal(expired.expired, true);
  const active = ops.subscriptionStatus('basic', '2025-12-16T00:00:00Z', now);
  assert.equal(active.expired, false);
  assert.equal(active.renewSoon, true);
  assert.equal(ops.subscriptionStatus('nope', '2026-01-01', now).error, '未知套餐');
});

test('40 审计日志留痕与过滤', () => {
  const e1 = ops.auditEntry('admin', 'issue', 'order-1', { n: 1 });
  const e2 = ops.auditEntry('user', 'redeem', 'order-2');
  const filtered = ops.filterAudit([e1, e2], 'admin');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].action, 'issue');
  assert.ok(e1.id.startsWith('AUD-'));
});

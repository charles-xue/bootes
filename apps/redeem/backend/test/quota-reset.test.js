'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const qr = require('../services/quota-reset');

const NOW = Date.parse('2026-12-13T12:00:00Z');

test('周期目录完整', () => {
  const cat = qr.cycleCatalog();
  assert.equal(cat.length, 3);
  assert.deepEqual(cat.map((c) => c.id), ['daily', 'weekly', 'monthly']);
});

test('nextResetAt 按周期推进', () => {
  const anchor = Date.parse('2026-12-13T00:00:00Z');
  assert.equal(qr.nextResetAt(NOW, 'daily', anchor), anchor + 86400 * 1000);
  assert.equal(qr.nextResetAt(NOW, 'weekly', anchor), anchor + 7 * 86400 * 1000);
  assert.equal(qr.nextResetAt(NOW, 'monthly', anchor), anchor + 30 * 86400 * 1000);
});

test('secondsUntilReset 非负且合理', () => {
  const anchor = Date.parse('2026-12-13T00:00:00Z');
  const s = qr.secondsUntilReset(NOW, 'daily', anchor);
  assert.equal(s, 12 * 3600);
});

test('evaluate 未到期不重置且剩余正确', () => {
  const ev = qr.evaluate({
    id: 'k1', cycle: 'daily', limit: 100, used: 30,
    periodAnchor: Date.parse('2026-12-13T00:00:00Z'),
  }, NOW);
  assert.equal(ev.needReset, false);
  assert.equal(ev.remaining, 70);
  assert.equal(ev.exhausted, false);
});

test('evaluate 到期触发重置', () => {
  const ev = qr.evaluate({
    id: 'k2', cycle: 'daily', limit: 100, used: 90,
    periodAnchor: Date.parse('2026-12-10T00:00:00Z'),
    lastResetAt: Date.parse('2026-12-12T00:00:00Z'),
  }, NOW);
  assert.equal(ev.needReset, true);
});

test('evaluate 用量封顶不产生负剩余', () => {
  const ev = qr.evaluate({ id: 'k3', cycle: 'daily', limit: 50, used: 999 }, NOW);
  assert.equal(ev.cappedUsed, 50);
  assert.equal(ev.remaining, 0);
  assert.equal(ev.exhausted, true);
});

test('planResets 只对到期启用项产出 action', () => {
  const plan = qr.planResets([
    { id: 'a', cycle: 'daily', limit: 100, used: 50, lastResetAt: Date.parse('2026-12-12T00:00:00Z') },
    { id: 'b', cycle: 'daily', limit: 100, used: 50, lastResetAt: Date.parse('2026-12-13T00:00:00Z'), periodAnchor: Date.parse('2026-12-13T00:00:00Z') },
    { id: 'c', cycle: 'daily', limit: 100, used: 50, lastResetAt: Date.parse('2026-12-10T00:00:00Z'), enabled: false },
  ], NOW);
  assert.equal(plan.evaluated, 3);
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].id, 'a');
  assert.equal(plan.actions[0].resetTo, 100);
  assert.equal(plan.skipped, 2);
});

test('checkQuota 各种判定', () => {
  const base = { id: 'q', cycle: 'daily', limit: 100, used: 30, periodAnchor: Date.parse('2026-12-13T00:00:00Z') };
  assert.equal(qr.checkQuota(base, 20, NOW).allowed, true);
  assert.equal(qr.checkQuota(base, 80, NOW).reason, 'insufficient');
  assert.equal(qr.checkQuota({ ...base, used: 100 }, 1, NOW).reason, 'exhausted');
  assert.equal(qr.checkQuota({ ...base, enabled: false }, 1, NOW).reason, 'disabled');
  assert.equal(qr.checkQuota({ ...base, lastResetAt: Date.parse('2026-12-10T00:00:00Z') }, 1, NOW).reason, 'needs_reset');
});

test('未知周期回退 daily', () => {
  const ev = qr.evaluate({ id: 'x', cycle: 'nope', limit: 10, used: 2 }, NOW);
  assert.equal(ev.cycle, 'daily');
  assert.equal(ev.remaining, 8);
});

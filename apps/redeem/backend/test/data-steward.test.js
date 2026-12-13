'use strict';

// 数据治理工具 4 项纯函数单测（零 DB、零网络、隔离并行会话）。

const test = require('node:test');
const assert = require('node:assert/strict');
const steward = require('../services/data-steward');

test('57 备份清单与恢复计划', () => {
  const tables = [{ name: 'users', rows: 100 }, { name: 'orders', rows: 500 }];
  const manifest = steward.backupManifest(tables, { at: '2026-02-01T10:00:00Z', database: 'db.sqlite' });
  assert.equal(manifest.totalRows, 600);
  assert.equal(manifest.tables.length, 2);
  assert.ok(manifest.snapshotId.startsWith('bak-'));
  const plan = steward.restorePlan(manifest, { strategy: 'merge' });
  assert.ok(plan.steps.some((s) => s.action === 'upsert-table'));
  assert.equal(plan.tableCount, 2);
  assert.throws(() => steward.restorePlan(manifest, { strategy: 'bogus' }));
  assert.throws(() => steward.restorePlan({ tables: [] }));
});

test('58 渠道对账导出', () => {
  const orders = [
    { channel: 'wechat', revenue: 1000, cost: 600 },
    { channel: 'wechat', revenue: 500, cost: 200 },
    { channel: 'alipay', revenue: 800, cost: 700 },
  ];
  const r = steward.channelReconciliation(orders);
  assert.equal(r.rows[0].channel, 'wechat');
  assert.equal(r.rows[0].revenue, 1500);
  assert.equal(r.rows[0].profit, 700);
  assert.equal(r.rows[0].margin, 46.7);
  assert.equal(r.totalProfit, 800);
  assert.ok(r.csv.includes('channel,orders,revenue'));
});

test('59 用户数据导出与注销', () => {
  const collections = {
    users: [{ userId: 'u1', name: 'A' }, { userId: 'u2', name: 'B' }],
    tokens: [{ user_id: 'u1', key: 'k1' }, { user_id: 'u2', key: 'k2' }],
  };
  const pack = steward.exportUserData('u1', collections);
  assert.equal(pack.recordCount, 2);
  assert.equal(pack.sections[0].records.length, 1);
  const plan = steward.erasurePlan('u1', collections, { mode: 'anonymize' });
  assert.equal(plan.totalAffected, 2);
  assert.ok(plan.targets.every((t) => t.action === 'anonymize'));
  assert.ok(plan.retain.includes('finance.ledger'));
  assert.throws(() => steward.erasurePlan('u1', collections, { mode: 'bogus' }));
});

test('60 配置快照 diff 与回滚', () => {
  const v1 = { rate: 1.0, limits: { qps: 10, daily: 1000 }, note: 'a' };
  const v2 = { rate: 1.2, limits: { qps: 20, daily: 1000 }, note: 'a' };
  const snap = steward.snapshotConfig(v1, '稳定版');
  assert.ok(snap.id.startsWith('cfg-'));
  assert.equal(snap.values['limits.qps'], 10);
  const diff = steward.configDiff(v1, v2);
  assert.equal(diff.count, 2);
  const plan = steward.rollbackPlan(v2, snap);
  assert.equal(plan.changeCount, 2);
  assert.ok(plan.changes.some((c) => c.key === 'limits.qps' && c.direction === '20 -> 10'));
  assert.ok(plan.steps.some((s) => s.action === 'reload'));
});

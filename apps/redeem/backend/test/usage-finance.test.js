'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

function tempDb(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bootes-${name}-`));
  return { dir, path: path.join(dir, 'db.sqlite') };
}

function freshRequire(relPath) {
  const full = require.resolve(relPath);
  delete require.cache[full];
  return require(relPath);
}

test('usage ledger: register, sync exhaustion and low-quota alerts', () => {
  const t = tempDb('usage');
  process.env.USAGE_DB_PATH = t.path;
  const usage = freshRequire('../services/usage-ledger');

  usage.register({ tokenId: 42, orderId: 'o-1', userId: 7, remainQuota: 1000, alertThreshold: 0.2 });
  assert.equal(usage.get(42, 'o-1').status, 'active');

  usage.sync({ tokenId: 42, orderId: 'o-1', remainQuota: 150, initialQuota: 1000 });
  const low = usage.get(42, 'o-1');
  assert.equal(low.status, 'low');
  assert.equal(low.used_quota, 850);

  usage.sync({ tokenId: 42, orderId: 'o-1', remainQuota: 0, initialQuota: 1000 });
  assert.equal(usage.get(42, 'o-1').status, 'exhausted');

  const alerts = usage.listAlerts();
  assert.ok(alerts.some((a) => a.kind === 'low_quota'));
  assert.ok(alerts.some((a) => a.kind === 'exhausted'));

  usage.disable({ tokenId: 42, orderId: 'o-1', reason: 'refund' });
  assert.equal(usage.get(42, 'o-1').status, 'disabled');
  assert.deepEqual(usage.listForUser(7).map((r) => r.order_id), ['o-1']);
  assert.deepEqual(usage.listForUser(8), []);
  usage.close();
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test('usage ledger: idempotent register does not duplicate', () => {
  const t = tempDb('usage-idem');
  process.env.USAGE_DB_PATH = t.path;
  const usage = freshRequire('../services/usage-ledger');
  usage.register({ tokenId: 1, orderId: 'x', userId: 1, remainQuota: 500 });
  usage.register({ tokenId: 1, orderId: 'x', userId: 1, remainQuota: 800 });
  assert.equal(usage.db.prepare('SELECT COUNT(*) AS n FROM usage_ledger').get().n, 1);
  assert.equal(usage.get(1, 'x').remain_quota, 800);
  usage.close();
  fs.rmSync(t.dir, { recursive: true, force: true });
});

test('finance report: CSV headers, BOM and gross margin', () => {
  const finance = require('../services/finance-report');
  assert.equal(finance.csvCell('a,b'), '"a,b"');
  assert.equal(finance.csvCell('a"b'), '"a""b"');
  const csv = finance.toCsv(['h1', 'h2'], [['a', 'b,c']]);
  assert.equal(csv, 'h1,h2\r\na,"b,c"');
});

test('finance report: aggregates from injected db', () => {
  const finance = require('../services/finance-report');
  const rows = [
    { date: '2026-12-12', total_orders: 10, success_orders: 8, failed_orders: 2, total_amount: 100 },
  ];
  const db = {
    prepare(sql) {
      return {
        all() { return sql.includes('statistics') ? rows : []; },
        get() {
          if (sql.includes('FROM orders o LEFT JOIN')) return { n: 2, revenue: 200, cost: 120 };
          return { orders: 10, completed: 8, failed: 2, refunded: 0 };
        },
      };
    },
  };
  assert.equal(finance.dailySummary(db, 7).length, 1);
  const daily = finance.exportDailyCsv(db, 7);
  assert.ok(daily.startsWith('\uFEFF'));
  assert.ok(daily.includes('80.0%'));
  const sum = finance.summary(db);
  assert.equal(sum.gross_margin, 80);
  const ordersCsv = finance.exportOrdersCsv(db);
  assert.ok(ordersCsv.includes('毛利'));
});

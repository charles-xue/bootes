// 回归：finance-report 必须同时支持「裸 SQLite handle」(单测 mock) 与「真实 db 模块」(生产注入)。
// 曾经生产环境 /api/finance/summary 报 500: db.prepare is not a function，单测却全绿——
// 因为单测注入的是裸 handle，而 server.js 注入的是 db 模块（handle 在 .db 上）。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-finint-'));
process.env.DB_PATH = path.join(tmp, 'main.db');
process.env.SESSION_SECRET = 'fin-int-secret';

const db = require('../db');
const finance = require('../services/finance-report');
db.initDatabase();

test('summary/CSV 接受真实 db 模块（handle 在 .db 上）', () => {
  const sum = finance.summary(db);
  assert.equal(sum.orders, 0);
  assert.equal(sum.revenue, 0);
  assert.ok('gross_margin' in sum);

  const daily = finance.exportDailyCsv(db, 7);
  assert.ok(daily.startsWith('\uFEFF'));
  assert.ok(daily.includes('日期'));

  const orders = finance.exportOrdersCsv(db, 5);
  assert.ok(orders.includes('卡密售价'));
});

test('redeem_codes.cost 列存在（财务对账毛利依赖）', () => {
  const cols = db.db.prepare('PRAGMA table_info(redeem_codes)').all().map((c) => c.name);
  assert.ok(cols.includes('cost'), 'redeem_codes 应有 cost 列');
});

test.after(() => {
  try { db.db.close(); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch (_) {}
});

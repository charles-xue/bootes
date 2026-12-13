'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

function listen(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function req(server, method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const opts = { method, headers: { ...headers } };
    let payload = '';
    if (body !== undefined) {
      payload = JSON.stringify(body);
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const r = http.request(`http://127.0.0.1:${server.address().port}${url}`, opts, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

test('finance router: auth gates, usage and CSV export', async () => {
  const usagePath = process.env.USAGE_DB_PATH;
  process.env.USAGE_DB_PATH = require('node:path').join(
    require('node:os').tmpdir(), `bootes-finance-route-${Date.now()}.db`
  );
  for (const k of ['../services/usage-ledger', '../routes/finance']) {
    delete require.cache[require.resolve(k)];
  }
  const createFinanceRouter = require('../routes/finance');
  const usage = require('../services/usage-ledger');

  const db = {
    getOrder: (id) => ({ order_id: id, user_id: 7, status: 'completed' }),
    prepare(sql) {
      return {
        all() { return sql.includes('statistics') ? [
          { date: '2026-12-12', total_orders: 5, success_orders: 4, failed_orders: 1, total_amount: 50 },
        ] : []; },
        get() {
          if (sql.includes('FROM orders o LEFT JOIN')) return { n: 1, revenue: 100, cost: 60 };
          return { orders: 5, completed: 4, failed: 1, refunded: 0 };
        },
      };
    },
  };
  // Minimal factories: attach identity from a header to emulate auth middleware.
  const auth = (req, _res, next) => {
    const id = Number(req.headers['x-test-user'] || 0);
    req.user = { id, role: req.headers['x-test-role'] || 'user' };
    next();
  };
  const admin = (req, res, next) => {
    if (req.user && req.user.role === 'admin') return next();
    return res.status(403).json({ error: 'forbidden', got: req.user });
  };

  const app = express();
  app.use(express.json());
  app.use('/api/finance', createFinanceRouter({ db, requireAuth: auth, requireAdmin: admin }));
  const server = await listen(app);

  try {
    usage.register({ tokenId: 9, orderId: 'o-9', userId: 7, remainQuota: 500 });

    let r = await req(server, 'GET', '/api/finance/usage/me', undefined, { 'x-test-user': '7' });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).items.length, 1);

    r = await req(server, 'GET', '/api/finance/usage/totals');
    assert.equal(r.status, 403, 'admin-only endpoint must reject');

    r = await req(server, 'GET', '/api/finance/usage/totals', undefined, {
      'x-test-user': '1', 'x-test-role': 'admin',
    });
    assert.equal(r.status, 200, `totals body: ${r.body}`);
    assert.equal(JSON.parse(r.body).tokens, 1);

    r = await req(server, 'GET', '/api/finance/export/daily.csv', undefined, {
      'x-test-user': '1', 'x-test-role': 'admin',
    });
    assert.equal(r.status, 200);
    assert.ok(r.body.includes('80.0%'));
    assert.ok(r.headers['content-disposition'].includes('attachment'));

    r = await req(server, 'POST', '/api/finance/usage/sync', {
      tokenId: 9, orderId: 'o-9', remainQuota: 0, initialQuota: 500,
    }, { 'x-test-user': '1', 'x-test-role': 'admin' });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).status, 'exhausted');

    usage.close();
  } finally {
    server.close();
    if (usagePath) process.env.USAGE_DB_PATH = usagePath;
    else delete process.env.USAGE_DB_PATH;
  }
});

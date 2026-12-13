'use strict';

// 数据治理路由冒烟测试：真实 express app + fetch，mock 鉴权，零 DB 零网络。

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const createStewardRouter = require('../routes/steward');

async function startServer(t) {
  const app = express();
  app.use(express.json());
  const pass = (req, res, next) => { req.user = { id: 'u1' }; next(); };
  app.use('/api/steward', createStewardRouter({ requireAuth: pass, requireAdmin: pass }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

async function post(base, path, body) {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

test('数据治理端点注册与响应', async (t) => {
  const base = await startServer(t);

  // 57 备份/恢复
  const manifest = await post(base, '/api/steward/backup/manifest', {
    tables: [{ name: 'users', rows: 100 }], options: { at: '2026-02-01T10:00:00Z' },
  });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.body.totalRows, 100);
  const plan = await post(base, '/api/steward/backup/restore-plan', { manifest: manifest.body });
  assert.equal(plan.status, 200);
  assert.equal(plan.body.strategy, 'merge');

  // 58 对账
  const rec = await post(base, '/api/steward/reconciliation', {
    orders: [{ channel: 'wechat', revenue: 1000, cost: 600 }],
  });
  assert.equal(rec.body.rows[0].profit, 400);

  // 59 导出/注销
  const exp = await post(base, '/api/steward/user/export', {
    userId: 'u1', collections: { users: [{ userId: 'u1', name: 'A' }] },
  });
  assert.equal(exp.body.recordCount, 1);
  const era = await post(base, '/api/steward/user/erasure-plan', {
    userId: 'u1', collections: { users: [{ userId: 'u1' }] },
  });
  assert.equal(era.body.totalAffected, 1);

  // 60 配置快照/回滚
  const snap = await post(base, '/api/steward/config/snapshot', {
    config: { rate: 1.0 }, label: 'v1',
  });
  assert.ok(snap.body.id.startsWith('cfg-'));
  const rb = await post(base, '/api/steward/config/rollback-plan', {
    current: { rate: 1.2 }, target: snap.body,
  });
  assert.equal(rb.body.changeCount, 1);
  assert.equal(rb.body.changes[0].direction, '1.2 -> 1');
});

test('错误输入返回 400', async (t) => {
  const base = await startServer(t);
  const bad = await post(base, '/api/steward/backup/restore-plan', { manifest: { tables: [] } });
  assert.equal(bad.status, 400);
  const badMode = await post(base, '/api/steward/user/erasure-plan', {
    userId: 'u1', collections: {}, options: { mode: 'bogus' },
  });
  assert.equal(badMode.status, 400);
});

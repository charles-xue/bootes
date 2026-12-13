// 用量明细透明化回归测试（对标 sub2api-relay 的 recent-usage / usage-summary）。
// 覆盖：按 user_id 强制归属、model/status 筛选、分页、按模型汇总、未登录拒绝。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-usagedetail-'));
process.env.DB_PATH = path.join(tmp, 'main.db');
process.env.SYNC_DB_PATH = path.join(tmp, 'sync.db');
process.env.SESSION_SECRET = 'usage-detail-secret';

const express = require('express');
const db = require('../db');
const usageSync = require('../services/usage-sync');
const authRoutes = require('../routes/auth');
const createUsageDetailRouter = require('../routes/usage-detail');
db.initDatabase();

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/usage-detail', createUsageDetailRouter({
  requireAuth: authRoutes.requireAuth, usageSync,
}));

let server, base;
function req(method, p, body, token) {
  return new Promise((resolve) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const data = body ? JSON.stringify(body) : null;
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    const u = new URL(base + p);
    const r = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers,
    }, (resp) => {
      let b = '';
      resp.on('data', (c) => (b += c));
      resp.on('end', () => resolve({ status: resp.statusCode, body: b }));
    });
    r.on('error', (e) => resolve({ status: 0, body: e.message }));
    if (data) r.write(data);
    r.end();
  });
}
async function register(username) {
  const r = await req('POST', '/api/auth/register', {
    username, email: username + '@x.com', password: 'pw123456',
  });
  return { token: JSON.parse(r.body).data.token };
}
function insert(userId, logId, model, status, cost, tokens) {
  usageSync.db.prepare(`
    INSERT OR IGNORE INTO usage_detail
      (log_id, user_id, order_id, model, status_code, prompt_tokens, completion_tokens,
       cache_read_tokens, cache_creation_tokens, quota, cost_cents)
    VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)
  `).run(logId, userId, 'order-' + userId, model, status, tokens, 0, tokens * 2, cost);
}

let alice, bob, aliceId, bobId;

test('setup: 两个用户 + 若干明细', async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
  alice = await register('detail_alice');
  bob = await register('detail_bob');
  aliceId = db.getSession(alice.token).user_id;
  bobId = db.getSession(bob.token).user_id;
  insert(aliceId, 1, 'gpt-4o', 200, 10, 100);
  insert(aliceId, 2, 'gpt-4o', 200, 20, 200);
  insert(aliceId, 3, 'claude-3', 429, 5, 50);
  insert(bobId, 4, 'gpt-4o', 200, 99, 999); // 他人的高成本记录
});

test('明细按 user_id 强制归属，看不到他人记录', async () => {
  const r = await req('GET', '/api/usage-detail/detail', null, alice.token);
  assert.equal(r.status, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.equal(data.meta.total, 3);
  assert.ok(data.items.every((x) => x.model === 'gpt-4o' || x.model === 'claude-3'));
  assert.ok(!JSON.stringify(data.items).includes('999'));
});

test('model 筛选 + status 筛选', async () => {
  const byModel = await req('GET', '/api/usage-detail/detail?model=claude-3', null, alice.token);
  const m = JSON.parse(byModel.body).data;
  assert.equal(m.meta.total, 1);
  assert.equal(m.items[0].status_code, 429);
  assert.deepEqual(m.models, ['claude-3', 'gpt-4o']);

  const byStatus = await req('GET', '/api/usage-detail/detail?status=429', null, alice.token);
  const s = JSON.parse(byStatus.body).data;
  assert.equal(s.meta.total, 1);
  assert.equal(s.items[0].model, 'claude-3');
});

test('分页', async () => {
  const r = await req('GET', '/api/usage-detail/detail?pageSize=2&page=2', null, alice.token);
  const d = JSON.parse(r.body).data;
  assert.equal(d.meta.page, 2);
  assert.equal(d.meta.totalPages, 2);
  assert.equal(d.items.length, 1);
});

test('按模型汇总', async () => {
  const r = await req('GET', '/api/usage-detail/summary', null, alice.token);
  const d = JSON.parse(r.body).data;
  assert.equal(d.length, 2);
  const gpt = d.find((x) => x.model === 'gpt-4o');
  assert.equal(gpt.requests, 2);
  assert.equal(gpt.cost_cents, 30);
  assert.equal(gpt.prompt_tokens, 300);
});

test('未登录拒绝', async () => {
  const r = await req('GET', '/api/usage-detail/detail');
  assert.equal(r.status, 401);
});

test('cleanup', () => {
  server.close();
  usageSync.close();
  db.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

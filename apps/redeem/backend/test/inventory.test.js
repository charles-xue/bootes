// 卡密库存测试：汇总、筛选分页、CSV 导出、管理员权限。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-inv-'));
process.env.DB_PATH = path.join(tmp, 'main.db');
process.env.CREDENTIAL_DB_PATH = path.join(tmp, 'cred.db');
process.env.SESSION_SECRET = 'inventory-test-secret';

const express = require('express');
const db = require('../db');
const authRoutes = require('../routes/auth');
const createInventoryRouter = require('../routes/inventory');
db.initDatabase();

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/inventory', createInventoryRouter({
  db, requireAuth: authRoutes.requireAuth, requireAdmin: authRoutes.requireAdmin,
}));

let server, base;
function req(method, p, body, token) {
  return new Promise((resolve) => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    const data = body ? JSON.stringify(body) : null;
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const u = new URL(base + p);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (resp) => {
      let b = '';
      resp.on('data', (c) => (b += c));
      resp.on('end', () => resolve({ status: resp.statusCode, body: b }));
    });
    r.on('error', (e) => resolve({ status: 0, body: e.message }));
    if (data) r.write(data);
    r.end();
  });
}

test('setup', async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
  // 造数据：5 unused + 2 used
  db.generateCodes(5, 'chatgpt', 'ChatGPT Plus', 100);
  const batch = db.generateCodes(2, 'claude', 'Claude Pro', 150);
  batch.forEach((c) => db.claimCode(c.code, 'order-x'));
});

test('未登录与越权访问被拒', async () => {
  assert.equal((await req('GET', '/api/inventory/codes')).status, 401);
  const reg = await req('POST', '/api/auth/register', { username: 'normal', email: 'n@x.com', password: 'pw123456' });
  const token = JSON.parse(reg.body).data.token;
  assert.equal((await req('GET', '/api/inventory/codes', null, token)).status, 403);
});

test('管理员可看汇总/分页/筛选', async () => {
  process.env.ADMIN_USERNAME = 'root_inv';
  process.env.ADMIN_EMAIL = 'root_inv@x.com';
  process.env.ADMIN_PASSWORD = 'pw123456';
  const admin = db.ensureBootstrapAdmin();
  assert.equal(admin.role, 'admin');
  const login = await req('POST', '/api/auth/login', { identifier: 'root_inv', password: 'pw123456' });
  const token = JSON.parse(login.body).data.token;

  const sum = await req('GET', '/api/inventory/summary', null, token);
  assert.equal(sum.status, 200);
  const sumData = JSON.parse(sum.body).data;
  assert.equal(sumData.byStatus.find((x) => x.status === 'unused').n, 5);
  assert.equal(sumData.byStatus.find((x) => x.status === 'used').n, 2);

  const list = await req('GET', '/api/inventory/codes?status=used&limit=1&page=1', null, token);
  assert.equal(list.status, 200);
  const d = JSON.parse(list.body).data;
  assert.equal(d.pagination.total, 2);
  assert.equal(d.codes.length, 1);
  assert.ok(d.codes.every((c) => c.status === 'used'));

  const byType = await req('GET', '/api/inventory/codes?type=claude', null, token);
  assert.equal(JSON.parse(byType.body).data.pagination.total, 2);
});

test('CSV 导出带 BOM 与表头，遵循筛选', async () => {
  const login = await req('POST', '/api/auth/login', { identifier: 'root_inv', password: 'pw123456' });
  const token = JSON.parse(login.body).data.token;
  const r = await req('GET', '/api/inventory/export.csv?status=unused', null, token);
  assert.equal(r.status, 200);
  assert.ok(r.body.startsWith('\uFEFF'), '应带 BOM');
  assert.ok(r.body.includes('product_name,price,status'));
  const lines = r.body.trim().split('\r\n');
  assert.equal(lines.length, 6, '表头 + 5 张未使用卡');
  assert.ok(lines.slice(1).every((l) => l.includes(',unused,')));
});

test.after(() => {
  if (server) server.close();
  try { require('../services/credential-store').close(); } catch (_) {}
  try { db.db.close(); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch (_) {}
});

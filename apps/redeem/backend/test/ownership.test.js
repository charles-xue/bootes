// 越权回归测试：验证 account_email（充值目标邮箱，用户自填）不能作为身份归属依据。
// 真实攻击路径：受害者【游客】下单（user_id=null，但 account_email=受害者邮箱），
// 攻击者随后注册该邮箱账号；旧代码用 user.email === account_email 匹配，
// 会把受害者的订单与 API key 算到攻击者名下。归属必须只认 user_id。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-own-'));
process.env.DB_PATH = path.join(tmp, 'main.db');
process.env.CREDENTIAL_DB_PATH = path.join(tmp, 'cred.db');
process.env.SESSION_SECRET = 'ownership-test-secret';
process.env.ONEAPI_BASE_URL = '';
process.env.ONEAPI_ADMIN_PASSWORD = '';

const express = require('express');
const db = require('../db');
const credentials = require('../services/credential-store');
const authRoutes = require('../routes/auth');
const createAccountRouter = require('../routes/account');
db.initDatabase();

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/account', createAccountRouter({
  db, requireAuth: authRoutes.requireAuth, requireAdmin: authRoutes.requireAdmin,
}));

let server;
let base;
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

test('setup', async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
});

test('抢注订单邮箱的账号，看不到原游客订单与 API key', async () => {
  // 受害者游客下单：没有登录态所以 user_id=null，但充值目标邮箱填了自己的邮箱
  const code = db.generateCodes(1, 'chatgpt', 'Plus', 100)[0].code;
  const orderId = db.createOrder({
    code, session: '{}', email: 'victim@x.com', userId: null,
  }).orderId;
  credentials.issue({ orderId, userId: null, email: 'victim@x.com', apiKey: 'sk-victim-secret' });

  // 攻击者注册该邮箱（受害者是游客，没占这个邮箱，注册去重挡不住）
  const reg = await req('POST', '/api/auth/register', {
    username: 'attacker', email: 'victim@x.com', password: 'pw123456',
  });
  assert.equal(reg.status, 200);
  const attackerToken = JSON.parse(reg.body).data.token;

  // 1) 直接查订单凭据 → 必须 403
  const cred = await req('GET', '/api/account/credentials/' + orderId, null, attackerToken);
  assert.equal(cred.status, 403, '仅凭注册了订单里的邮箱不得读取他人凭据');
  assert.ok(!(cred.body || '').includes('sk-victim-secret'), '响应不得泄露 API key');

  // 2) /me 里不得出现该游客订单或 key（旧代码会凭 email 匹配泄露）
  const me = await req('GET', '/api/account/me', null, attackerToken);
  assert.equal(me.status, 200);
  const meData = JSON.parse(me.body).data;
  assert.equal(meData.orders.some((o) => o.orderId === orderId), false, '不得凭邮箱匹配看到游客订单');
  assert.equal(meData.credentials.some((c) => c.api_key === 'sk-victim-secret'), false, '不得凭邮箱匹配看到游客订单的 API key');
});

test('登录用户下单后仍能看到自己的订单与 API key', async () => {
  const user = db.createUser({ username: 'alice', email: 'alice@x.com', password: 'pw123456' });
  const code = db.generateCodes(1, 'chatgpt', 'Plus', 100)[0].code;
  const orderId = db.createOrder({
    code, session: '{}', email: 'alice@x.com', userId: user.id,
  }).orderId;
  credentials.issue({ orderId, userId: user.id, email: 'alice@x.com', apiKey: 'sk-alice-key' });

  const login = await req('POST', '/api/auth/login', { identifier: 'alice', password: 'pw123456' });
  const token = JSON.parse(login.body).data.token;
  const me = await req('GET', '/api/account/me', null, token);
  const data = JSON.parse(me.body).data;
  assert.ok(data.orders.some((o) => o.orderId === orderId), '本人应看到自己的订单');
  assert.ok(data.credentials.some((c) => c.api_key === 'sk-alice-key'), '本人应看到自己的 API key');

  const cred = await req('GET', '/api/account/credentials/' + orderId, null, token);
  assert.equal(cred.status, 200, '本人应能查自己的订单凭据');
});

test.after(() => {
  if (server) server.close();
  try { credentials.close(); } catch (_) {}
  try { db.db.close(); } catch (_) {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

'use strict';

// One API 自动发令牌 + 用户中心 + 凭据存储的测试。
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const dbPath = path.join(os.tmpdir(), `bootes-oneapi-${process.pid}-${Date.now()}.db`);
const credPath = path.join(os.tmpdir(), `bootes-cred-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbPath;
process.env.CREDENTIAL_DB_PATH = credPath;
process.env.SESSION_SECRET = 'oneapi-test-secret-' + process.pid;

const db = require('../db');
const oneapi = require('../services/oneapi-client');
const credentials = require('../services/credential-store');
db.initDatabase();

function makeCode() {
  return db.generateCodes(1, 'chatgpt', 'ChatGPT Plus', 168)[0].code;
}

function mockOneApi(t, tokenKey = 'sk-issued-key') {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ url: req.url, method: req.method, cookie: req.headers.cookie, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/user/login') {
        const { username, password } = JSON.parse(body);
        if (username === 'root' && password === 'pw') {
          return res.end(JSON.stringify({ success: true, data: { cookie: 'session=logincookie' } }));
        }
        return res.end(JSON.stringify({ success: false, message: 'bad' }));
      }
      if (req.url === '/api/token/' && req.method === 'POST') {
        const payload = JSON.parse(body);
        return res.end(JSON.stringify({
          success: true,
          data: { id: 7, key: tokenKey, name: payload.name, remain_quota: payload.remain_quota },
        }));
      }
      res.end(JSON.stringify({ success: false, message: 'not found' }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(() => new Promise((r) => server.close(r)));
    resolve({ server, calls, baseUrl: `http://127.0.0.1:${server.address().port}` });
  }));
}

test('One API 登录 + 创建令牌返回 key', async (t) => {
  const api = await mockOneApi(t);
  process.env.ONEAPI_BASE_URL = api.baseUrl;
  process.env.ONEAPI_ADMIN_USER = 'root';
  process.env.ONEAPI_ADMIN_PASSWORD = 'pw';
  delete process.env.ONEAPI_SESSION_COOKIE;

  assert.equal(oneapi.isConfigured(), true);
  const issued = await oneapi.createToken({ name: 'redeem:test', remainQuota: 100 });
  assert.equal(issued.key, 'sk-issued-key');
  assert.equal(issued.tokenId, 7);
  assert.equal(api.calls[0].url, '/api/user/login');
  assert.equal(api.calls[1].url, '/api/token/');
  assert.match(api.calls[1].cookie, /session=logincookie/);
});

test('直接配置 SESSION_COOKIE 时跳过登录', async (t) => {
  const api = await mockOneApi(t, 'sk-cookie-key');
  process.env.ONEAPI_BASE_URL = api.baseUrl;
  process.env.ONEAPI_SESSION_COOKIE = 'session=mycookie';

  const issued = await oneapi.createToken({ name: 'x' });
  assert.equal(issued.key, 'sk-cookie-key');
  assert.equal(api.calls.length, 1, '应只有一次 createToken 调用');
  assert.equal(api.calls[0].cookie, 'session=mycookie');
});

test('未配置凭证时 isConfigured 为 false', () => {
  const savedUrl = process.env.ONEAPI_BASE_URL;
  const savedCookie = process.env.ONEAPI_SESSION_COOKIE;
  const savedPass = process.env.ONEAPI_ADMIN_PASSWORD;
  delete process.env.ONEAPI_BASE_URL;
  delete process.env.ONEAPI_SESSION_COOKIE;
  delete process.env.ONEAPI_ADMIN_PASSWORD;
  assert.equal(oneapi.isConfigured(), false);
  if (savedUrl) process.env.ONEAPI_BASE_URL = savedUrl;
  if (savedCookie) process.env.ONEAPI_SESSION_COOKIE = savedCookie;
  if (savedPass) process.env.ONEAPI_ADMIN_PASSWORD = savedPass;
});

test('凭据存储：发放、按用户查询、按订单查询', () => {
  credentials.issue({
    orderId: 'order-1', userId: 42, email: 'u@example.com',
    apiKey: 'sk-1', tokenId: 1, tokenName: 'n1', remainQuota: 100,
  });
  const mine = credentials.listForUser(42, 'u@example.com');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].api_key, 'sk-1');
  assert.equal(mine[0].status, 'issued');
  assert.equal(credentials.listForOrder('order-1').length, 1);
  assert.equal(credentials.countIssued() >= 1, true);

  // 重发覆盖同一订单+provider，不产生重复
  credentials.issue({ orderId: 'order-1', userId: 42, apiKey: 'sk-2' });
  assert.equal(credentials.listForOrder('order-1').length, 1);
  assert.equal(credentials.listForOrder('order-1')[0].api_key, 'sk-2');
});

test('不同用户查不到彼此的凭据', () => {
  assert.equal(credentials.listForUser(999, 'other@example.com').length, 0);
});

test('订单完成后自动发放令牌（wireAutoIssue）', async (t) => {
  const api = await mockOneApi(t, 'sk-auto');
  process.env.ONEAPI_BASE_URL = api.baseUrl;
  process.env.ONEAPI_SESSION_COOKIE = 'session=c';

  const { wireAutoIssue } = require('../services/auto-issue');
  assert.equal(wireAutoIssue(db), true);
  assert.equal(wireAutoIssue(db), false, '不应重复包装');

  const user = db.createUser({ username: 'u1', email: 'a1@x.com', password: 'pw123456' });
  const code = makeCode();
  const orderId = db.createOrder({
    code, session: '{}', email: 'a1@x.com', userId: user.id,
  }).orderId;
  db.updateOrderStatus(orderId, 'completed');

  // setImmediate 异步触发，轮询等待
  await new Promise((resolve) => setTimeout(resolve, 200));
  const creds = credentials.listForOrder(orderId);
  assert.equal(creds.length, 1);
  assert.equal(creds[0].api_key, 'sk-auto');
});

test.after(() => {
  try { credentials.close(); } catch (_) {}
  for (const p of [dbPath, credPath]) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { fs.unlinkSync(p + suffix); } catch (_) {}
    }
  }
});

// 子 Key 分发回归测试（对标 sub2api-relay 的子 Key 业务点）。
// 覆盖：归属隔离、额度预算、启停/删除调用、越权拒绝、上限与校验。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-subkey-'));
process.env.DB_PATH = path.join(tmp, 'main.db');
process.env.CREDENTIAL_DB_PATH = path.join(tmp, 'cred.db');
process.env.SUBKEY_DB_PATH = path.join(tmp, 'subkey.db');
process.env.SESSION_SECRET = 'subkey-test-secret';

const express = require('express');
const db = require('../db');
const credentials = require('../services/credential-store');
const subkeys = require('../services/subkey-store');
const authRoutes = require('../routes/auth');
const createSubkeyRouter = require('../routes/subkeys');
db.initDatabase();

// mock One API：记录调用，不依赖真实网络
let nextTokenId = 100;
const calls = [];
const mockOneapi = {
  isConfigured: () => true,
  createToken: async ({ name, remainQuota, models, expiredTime }) => {
    calls.push({ fn: 'createToken', name, remainQuota, models, expiredTime });
    return { key: 'sk-sub-' + nextTokenId + 'abcdefgh', tokenId: nextTokenId++, name, remainQuota };
  },
  setTokenStatus: async ({ id, status }) => { calls.push({ fn: 'status', id, status }); return { id, status }; },
  deleteToken: async ({ id }) => { calls.push({ fn: 'delete', id }); return { id, deleted: true }; },
};

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/subkeys', createSubkeyRouter({
  db, requireAuth: authRoutes.requireAuth, oneapi: mockOneapi, credentials, subkeys,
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
  return JSON.parse(r.body).data.token;
}
function issueMain(userId, remainQuota) {
  credentials.issue({
    orderId: 'order-' + userId, userId, apiKey: 'sk-main-' + userId,
    tokenId: 500 + userId, tokenName: 'redeem:main', remainQuota,
  });
  return credentials.listForUser(userId)[0];
}

let alice, bob, aliceMain, bobMain;

test('setup: 两个用户各有一张主令牌', async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
  const a = await register('subkey_alice');
  const b = await register('subkey_bob');
  // 从 token 解析 user id 不便，直接查 session
  alice = { token: a, id: db.getSession(a).user_id };
  bob = { token: b, id: db.getSession(b).user_id };
  aliceMain = issueMain(alice.id, 1000);
  bobMain = issueMain(bob.id, 1000);
  assert.ok(aliceMain.id && bobMain.id);
});

test('创建子 Key：携带额度/模型白名单，返回尾号不泄露完整 key', async () => {
  const r = await req('POST', `/api/subkeys/${aliceMain.id}`, {
    name: '手机', quotaLimit: 300, models: 'gpt-4o,claude-3', expiredTime: -1,
  }, alice.token);
  assert.equal(r.status, 200, r.body);
  const data = JSON.parse(r.body).data;
  assert.equal(data.quota_limit, 300);
  assert.equal(data.models, 'gpt-4o,claude-3');
  assert.equal(data.status, 'active');
  assert.ok(data.keyTail && data.keyTail.length === 4);
  assert.ok(!JSON.stringify(data).includes('sk-sub-')); // 完整 key 不回传
  const createCall = calls.filter((c) => c.fn === 'createToken').pop();
  assert.equal(createCall.remainQuota, 300);
  assert.equal(createCall.models, 'gpt-4o,claude-3');
});

test('额度预算：累计上限不超主令牌额度，超出被拒', async () => {
  const budget = subkeys.quotaBudget(aliceMain.id, aliceMain.remain_quota);
  assert.equal(budget.used, 300);
  assert.equal(budget.remaining, 700);
  const ok = await req('POST', `/api/subkeys/${aliceMain.id}`, {
    name: '电脑', quotaLimit: 700,
  }, alice.token);
  assert.equal(ok.status, 200, ok.body);
  const over = await req('POST', `/api/subkeys/${aliceMain.id}`, {
    name: '超发', quotaLimit: 1,
  }, alice.token);
  assert.equal(over.status, 409);
  assert.match(JSON.parse(over.body).error, /额度不足/);
});

test('越权：不能对他人主令牌创建/查看子 Key', async () => {
  const create = await req('POST', `/api/subkeys/${bobMain.id}`, {
    name: '窃取', quotaLimit: 100,
  }, alice.token);
  assert.equal(create.status, 404);
  const list = await req('GET', `/api/subkeys/${bobMain.id}`, null, alice.token);
  assert.equal(list.status, 404);
});

test('启停与删除：调用 One API status_only / delete，本地状态同步', async () => {
  const list = await req('GET', `/api/subkeys/${aliceMain.id}`, null, alice.token);
  const sub = JSON.parse(list.body).data.items.find((x) => x.name === '手机');
  assert.ok(sub);

  const off = await req('POST', `/api/subkeys/${aliceMain.id}/${sub.id}/status`, {
    enabled: false,
  }, alice.token);
  assert.equal(off.status, 200, off.body);
  assert.equal(JSON.parse(off.body).data.status, 'disabled');
  const statusCall = calls.filter((c) => c.fn === 'status').pop();
  assert.equal(statusCall.status, 2);

  const on = await req('POST', `/api/subkeys/${aliceMain.id}/${sub.id}/status`, {
    enabled: true,
  }, alice.token);
  assert.equal(on.status, 200, on.body);
  assert.equal(JSON.parse(on.body).data.status, 'active');
  assert.equal(calls.filter((c) => c.fn === 'status').pop().status, 1);

  const del = await req('DELETE', `/api/subkeys/${aliceMain.id}/${sub.id}`, null, alice.token);
  assert.equal(del.status, 200, del.body);
  assert.equal(calls.filter((c) => c.fn === 'delete').pop().id, sub.token_id);
  // 删除后额度预算释放
  assert.equal(subkeys.quotaBudget(aliceMain.id, aliceMain.remain_quota).used, 700);
});

test('校验：非正额度被拒；未登录被拒', async () => {
  const bad = await req('POST', `/api/subkeys/${aliceMain.id}`, {
    name: 'bad', quotaLimit: 0,
  }, alice.token);
  assert.equal(bad.status, 400);
  const noauth = await req('GET', `/api/subkeys/${aliceMain.id}`);
  assert.equal(noauth.status, 401);
});

test('cleanup', () => {
  server.close();
  credentials.close();
  subkeys.close();
  db.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

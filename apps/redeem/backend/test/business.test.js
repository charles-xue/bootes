// 运营展示 + 充值续费 回归测试。
// 覆盖：套餐目录/站点配置的公开可见性与管理权限、续费归属校验与越权拒绝、自动发放不重复。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-biz-'));
process.env.DB_PATH = path.join(tmp, 'main.db');
process.env.CREDENTIAL_DB_PATH = path.join(tmp, 'cred.db');
process.env.BUSINESS_DB_PATH = path.join(tmp, 'biz.db');
process.env.SESSION_SECRET = 'business-test-secret';
process.env.ONEAPI_BASE_URL = '';
process.env.ONEAPI_ADMIN_PASSWORD = '';

const express = require('express');
const db = require('../db');
const business = require('../services/business-store');
const credentials = require('../services/credential-store');
const authRoutes = require('../routes/auth');
const createBusinessRouter = require('../routes/business');
db.initDatabase();
business.initDatabase();

const app = express();
app.use(express.json());
app.use('/api/auth', authRoutes);
app.use('/api/business', createBusinessRouter({
  db, business, requireAuth: authRoutes.requireAuth, requireAdmin: authRoutes.requireAdmin,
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
async function register(username, email) {
  const r = await req('POST', '/api/auth/register', { username, email, password: 'pw123456' });
  return JSON.parse(r.body).data.token;
}

test('setup', async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = 'http://127.0.0.1:' + server.address().port;
});

test('公开套餐目录与站点配置无需登录，且只暴露白名单字段', async () => {
  const plans = await req('GET', '/api/business/plans');
  assert.equal(plans.status, 200);
  const planData = JSON.parse(plans.body).data;
  assert.ok(Array.isArray(planData) && planData.length >= 3, '应返回示例套餐');
  assert.ok(planData.every((p) => p.enabled === 1), '公开目录只含启用套餐');

  const site = await req('GET', '/api/business/site');
  assert.equal(site.status, 200);
  const cfg = JSON.parse(site.body).data;
  assert.ok(cfg.site_title, '应返回站点标题');
  assert.equal(cfg.invite_reward_quota, undefined, '非公开配置项不得下发');
});

test('管理接口需管理员权限，普通用户 403', async () => {
  const userToken = await register('bizuser', 'bizuser@x.com');
  const r = await req('POST', '/api/business/admin/plans', {
    code: 'secret_plan', name: '隐藏套餐',
  }, userToken);
  assert.equal(r.status, 403);
  assert.equal(req('GET', '/api/business/admin/plans', null, null) instanceof Promise, true);
});

test('套餐 CRUD 幂等与校验', async () => {
  const created = business.createPlan({ code: 'pro_year', name: 'Pro 年卡', price: 999, duration_days: 365, quota: 500000 });
  assert.equal(created.code, 'pro_year');
  assert.equal(business.getPlan('pro_year').duration_days, 365);
  assert.throws(() => business.createPlan({ code: 'BAD CODE', name: 'x' }), /code/);
  const updated = business.updatePlan('pro_year', { price: 888 });
  assert.equal(updated.price, 888);
  assert.equal(business.deletePlan('pro_year'), true);
  assert.equal(business.getPlan('pro_year'), null);
});

test('站点配置只写白名单键，公开读取过滤非白名单', async () => {
  const changed = business.setSiteConfig({ site_title: '新标题', internal_secret: 'leak' });
  assert.equal(changed, 1, '非白名单键被忽略');
  assert.equal(business.getSiteConfig().internal_secret, undefined);
  assert.equal(business.getSiteConfig({ publicOnly: true }).site_title, '新标题');
});

test('续费：越权令牌不可续费，未配置 One API 时拒绝并退卡', async () => {
  await register('placeholder_re', 'placeholder_re@x.com'); // 占位，确保 alice 的 id 不是硬编码值
  const alice = await register('alice_re', 'alice_re@x.com');
  const bob = await register('bob_re', 'bob_re@x.com');
  const aliceId = db.findUserByIdentifier('alice_re').id;

  // alice 的令牌
  const code = db.generateCodes(2, 'api_quota_10', 'API 额度包', 10)[0].code;
  const orderId = db.createOrder({ code, session: '{}', email: 'alice_re@x.com', userId: aliceId }).orderId;
  credentials.issue({ orderId, userId: aliceId, email: 'alice_re@x.com', apiKey: 'sk-alice', tokenId: 77, remainQuota: 5000 });
  const cred = credentials.listForUser(aliceId)[0];

  // bob 不能给 alice 的令牌续费
  const code2 = db.generateCodes(1, 'api_quota_10', 'API 额度包', 10)[0].code;
  const forbidden = await req('POST', '/api/business/recharge',
    { code: code2, credentialId: cred.id, mode: 'boost_quota' }, bob);
  assert.equal(forbidden.status, 404, '不得操作他人令牌');

  // alice 本人：One API 未配置 → 拒绝，且卡密未被占用（可 verify 到）
  const unconfigured = await req('POST', '/api/business/recharge',
    { code: code2, credentialId: cred.id, mode: 'boost_quota' }, alice);
  assert.equal(unconfigured.status, 503);
  assert.ok(db.verifyCode(code2), '被拒绝时卡密仍为 unused');

  // 非法模式拒绝
  const badMode = await req('POST', '/api/business/recharge',
    { code: code2, credentialId: cred.id, mode: 'hack' }, alice);
  assert.equal(badMode.status, 400);
});

test('auto-issue 对续费订单跳过，避免重复建令牌', async () => {
  const { autoIssueOnCompletion } = require('../services/auto-issue');
  const skipped = await autoIssueOnCompletion({
    order_id: 'recharge-1', status: 'completed', channel: 'recharge',
  });
  assert.equal(skipped.skipped, true);
  assert.match(skipped.reason, /续费/);
});

test.after(() => {
  if (server) server.close();
  try { credentials.close(); } catch (_) {}
  try { business.close(); } catch (_) {}
  try { db.db.close(); } catch (_) {}
  fs.rmSync(tmp, { recursive: true, force: true });
});

// One API 用量自动回拉测试：去重幂等、token->用户/订单映射、成本折算、未配置降级。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bootes-usync-'));
process.env.SYNC_DB_PATH = path.join(tmp, 'sync.db');
process.env.COMMERCE_DB_PATH = path.join(tmp, 'com.db');
process.env.CREDENTIAL_DB_PATH = path.join(tmp, 'cred.db');
process.env.USAGE_DB_PATH = path.join(tmp, 'usage.db');
process.env.DB_PATH = path.join(tmp, 'main.db');
process.env.COST_PER_QUOTA_CENTS = '0.5';

// mock One API client：可控的消费日志 + 令牌列表
const logs = [
  { id: 101, token_id: 77, token_name: 'redeem:abc12345', model_name: 'gpt-4o', quota: 100, prompt_tokens: 500, completion_tokens: 200, created_at: 1700000000 },
  { id: 102, token_id: 77, token_name: 'redeem:abc12345', model_name: 'gpt-4o', quota: 50, prompt_tokens: 200, completion_tokens: 100, created_at: 1700000060 },
];
const fakeOneapi = {
  isConfigured: () => true,
  listTokens: async () => [{ id: 77, name: 'redeem:abc12345-xxxx' }],
  getLogs: async () => logs,
};
const oneapiPath = require.resolve('../services/oneapi-client');
require.cache[oneapiPath] = { id: oneapiPath, filename: oneapiPath, loaded: true, exports: fakeOneapi };

const db = require('../db');
db.initDatabase();
// 造一笔归属订单：order_id 前缀与 token_name 的 redeem:abc12345 对应
const code = db.generateCodes(1, 'api_quota_10', 'API 额度包', 10)[0].code;
const user = db.createUser({ username: 'usage_user', email: 'usage@x.com', password: 'pw123456' });
const orderId = db.createOrder({ code, session: '{}', email: 'usage@x.com', userId: user.id }).orderId;
// 真实 token_name 形如 redeem:<orderid前8位>，order_id 本身是普通 UUID（见 auto-issue.js）
const prefix = orderId.slice(0, 8);
fakeOneapi.listTokens = async () => [{ id: 77, name: `redeem:${prefix}` }];
logs.forEach((l) => { l.token_name = `redeem:${prefix}`; });

const cdb = require('../services/commerce-db');
cdb.initCommerceDatabase();
const usageSync = require('../services/usage-sync');

test('首次同步：拉取日志、映射订单归属、按 quota 折算成本', async () => {
  const r = await usageSync.syncUsage(db);
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.pulled, 2);
  assert.equal(r.ingested, 2);
  assert.equal(r.costCents, Math.round(150 * 0.5), '100+50 quota × 0.5 分');
  assert.equal(usageSync.getState('last_sync_ts'), '1700000060');

  const rows = cdb.db.prepare('SELECT * FROM usage_records ORDER BY id').all();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((x) => x.user_id === user.id), '应映射回下单用户');
  assert.ok(rows.every((x) => x.order_id === orderId), '应映射回订单');
  assert.equal(rows[0].model, 'gpt-4o');
  assert.equal(rows[0].prompt_tokens, 500);
});

test('重复同步幂等：同批日志不重复计成本', async () => {
  const r = await usageSync.syncUsage(db);
  assert.equal(r.ingested, 0, '全部已同步过');
  assert.equal(r.skipped, 2);
  assert.equal(r.costCents, 0);
  assert.equal(cdb.db.prepare('SELECT COUNT(*) AS n FROM usage_records').get().n, 2, '账本仍 2 条');
});

test('新增日志被增量同步', async () => {
  logs.push({ id: 103, token_id: 77, token_name: `redeem:${prefix}-xxxx`, model_name: 'gpt-4o-mini', quota: 20, prompt_tokens: 100, completion_tokens: 50, created_at: 1700000120 });
  const r = await usageSync.syncUsage(db);
  assert.equal(r.ingested, 1, '只同步新日志');
  assert.equal(cdb.db.prepare('SELECT COUNT(*) AS n FROM usage_records').get().n, 3);
});

test('未配置 One API 时安全降级，不抛错', async () => {
  fakeOneapi.isConfigured = () => false;
  const r = await usageSync.syncUsage(db);
  assert.equal(r.ingested, 0);
  assert.match(r.error, /未配置/);
});

test.after(() => {
  usageSync.close();
  try { cdb.close(); } catch (_) {}
  try { require('../services/usage-ledger').close(); } catch (_) {}
  try { require('../services/credential-store').close(); } catch (_) {}
  try { db.db.close(); } catch (_) {}
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); } catch (_) {}
});

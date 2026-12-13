'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const dbPath = path.join(os.tmpdir(), `bootes-redeem-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbPath;

const db = require('../db');
const { processRecharge } = require('../services/recharge');

db.initDatabase();

function makeCode() {
  return db.generateCodes(1, 'chatgpt', 'ChatGPT Plus', 168)[0].code;
}

test('卡密只能被原子领取一次', () => {
  const code = makeCode();
  const first = db.createOrder({ code, session: '{}', email: 'a@example.com' });
  assert.ok(first.orderId);
  assert.equal(db.getOrder(first.orderId).status, 'processing');
  assert.throws(() => db.createOrder({ code, session: '{}', email: 'b@example.com' }), /卡密/);
  assert.equal(db.getOrder(first.orderId).code, code);
});

test('mock 充值成功会完成订单', async () => {
  db.addChannel('mock-ok', 'mock', JSON.stringify({}));
  const orderId = db.createOrder({ code: makeCode(), session: '{}', email: 'a@example.com' }).orderId;
  const order = db.getOrder(orderId);
  const result = await processRecharge(order, db.getChannels().find((c) => c.name === 'mock-ok'));
  assert.equal(result.success, true);
  db.updateOrderStatus(orderId, 'completed');
  assert.equal(db.getOrder(orderId).status, 'completed');
});

test('充值失败退卡后可重试并再次领取', async () => {
  db.addChannel('mock-fail', 'mock', JSON.stringify({ mock_success: false, mock_error: '通道维护' }));
  const orderId = db.createOrder({ code: makeCode(), session: '{}', email: 'a@example.com' }).orderId;
  const order = db.getOrder(orderId);

  const result = await processRecharge(order, db.getChannels().find((c) => c.name === 'mock-fail'));
  assert.equal(result.success, false);
  db.updateOrderStatus(orderId, 'failed', result.error);
  db.refundCode(orderId, result.error);

  assert.equal(db.getOrder(orderId).status, 'refunded');
  assert.equal(db.verifyCode(order.code).code, order.code);

  assert.equal(db.claimForRetry(orderId), true);
  assert.equal(db.verifyCode(order.code), null);
  assert.equal(db.getOrder(orderId).status, 'processing');
  assert.equal(db.claimForRetry(orderId), false);
});

test('http 通道真实调用并插值订单字段', async () => {
  let received;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received = { url: req.url, headers: req.headers, body };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, order: JSON.parse(body).orderId }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const orderId = db.createOrder({ code: makeCode(), session: '{"email":"x@y.z"}', email: 'a@example.com' }).orderId;
    const order = db.getOrder(orderId);
    const channel = {
      name: 'local-http',
      type: 'http',
      config: JSON.stringify({
        url: `http://127.0.0.1:${port}/recharge?plan={{plan}}`,
        headers: { 'X-Test': 'yes' },
        apiKeyHeader: 'X-Api-Key',
        apiKey: 'secret-value',
        body: JSON.stringify({ orderId: '{{orderId}}', email: '{{email}}', session: '{{session}}' }),
        successField: 'ok'
      })
    };
    const result = await processRecharge(order, channel);
    assert.equal(result.success, true);
    assert.equal(received.url, `/recharge?plan=${encodeURIComponent(order.target_plan)}`);
    assert.equal(received.headers['x-test'], 'yes');
    assert.equal(received.headers['x-api-key'], 'secret-value');
    const body = JSON.parse(received.body);
    assert.equal(body.orderId, orderId);
    assert.equal(body.email, 'a@example.com');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('卡密生成使用密码学随机且不混淆字符', () => {
  const codes = db.generateCodes(20, 'chatgpt', 'ChatGPT Plus', 168).map((item) => item.code);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) {
    assert.match(code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{16}$/);
  }
});

test.after(() => {
  try { fs.unlinkSync(dbPath); } catch (error) { /* ignore */ }
  try { fs.unlinkSync(`${dbPath}-journal`); } catch (error) { /* ignore */ }
});

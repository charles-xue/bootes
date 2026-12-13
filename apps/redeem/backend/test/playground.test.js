'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { createPlayground } = require('../services/playground');
const createPlaygroundRouter = require('../routes/playground');

const creds = {
  listForUser(userId) {
    return [
      { token_id: 11, order_id: 'o1', token_name: '主力令牌', apiKey: 'sk-abcdef1234567890', status: 'issued', provider: 'one-api' },
      { token_id: 12, order_id: 'o2', token_name: '备用', apiKey: 'sk-zzzz9999yyyy8888', status: 'issued' },
      { token_id: 13, order_id: 'o3', token_name: '失效', apiKey: 'sk-badbadbadbad', status: 'failed' },
    ].filter((c) => (userId === 7 ? true : false));
  },
};

function fakeUpstream({ ok = true, status = 200, body = '{"choices":[{"message":{"content":"hi"}}]}', ctype = 'application/json' } = {}) {
  return {
    ok, status,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? ctype : null) },
    text: async () => body,
  };
}

test('listPlayableTokens 只回元数据、脱敏 key、排除失效令牌', () => {
  const pg = createPlayground({ credentials: creds });
  const tokens = pg.listPlayableTokens(7);
  assert.equal(tokens.length, 2);
  assert.equal(tokens[0].maskedKey, 'sk-abc****7890');
  assert.ok(!JSON.stringify(tokens).includes('sk-abcdef1234567890'));
  assert.equal(pg.listPlayableTokens(8).length, 0);
});

test('normalizeInput 校验 role / 空内容 / 上限', () => {
  const pg = createPlayground({ credentials: creds });
  assert.throws(() => pg.normalizeInput({ model: 'm', messages: [] }), /messages 不能为空/);
  assert.throws(() => pg.normalizeInput({ model: 'm', messages: [{ role: 'hacker', content: 'x' }] }), /非法 role/);
  assert.throws(() => pg.normalizeInput({ model: 'm', messages: [{ role: 'user', content: '  ' }] }), /不能为空/);
  const ok = pg.normalizeInput({ model: 'm', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(ok.messages[0].role, 'user');
});

test('run 按归属取 key 调用模型，返回不带明文 key', async () => {
  let capturedKey;
  const pg = createPlayground({
    credentials: creds,
    callModel: async ({ apiKey }) => { capturedKey = apiKey; return fakeUpstream(); },
  });
  const result = await pg.run({
    userId: 7, tokenId: 12,
    input: { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] },
  });
  assert.equal(result.ok, true);
  assert.equal(capturedKey, 'sk-zzzz9999yyyy8888');
  assert.ok(!JSON.stringify(result).includes('sk-zzzz9999yyyy8888'));
  assert.equal(result.maskedKey, 'sk-zzz****8888');
});

test('run 拒绝他人令牌与失效令牌', async () => {
  const pg = createPlayground({ credentials: creds, callModel: async () => fakeUpstream() });
  const notMine = await pg.run({ userId: 8, tokenId: 11, input: { model: 'm', messages: [{ role: 'user', content: 'x' }] } });
  assert.equal(notMine.ok, false);
  assert.equal(notMine.status, 404);
  const failed = await pg.run({ userId: 7, tokenId: 13, input: { model: 'm', messages: [{ role: 'user', content: 'x' }] } });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 403);
});

test('run 上游非 2xx 返回明确错误', async () => {
  const pg = createPlayground({
    credentials: creds,
    callModel: async () => fakeUpstream({ ok: false, status: 401, body: 'invalid key' }),
  });
  const result = await pg.run({ userId: 7, tokenId: 11, input: { model: 'm', messages: [{ role: 'user', content: 'x' }] } });
  assert.equal(result.ok, false);
  assert.equal(result.status, 502);
  assert.match(result.upstream, /invalid key/);
});

test('HTTP 冒烟：status 与 chat 路由，鉴权与归属', async (t) => {
  const pg = createPlayground({ credentials: creds, callModel: async () => fakeUpstream() });
  const app = express();
  app.use(express.json());
  const requireAuth = (req, res, next) => { req.user = { id: Number(req.headers['x-user']) || 7 }; next(); };
  app.use('/api/playground', createPlaygroundRouter({ requireAuth, playground: pg }));

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  t.after(() => server.close());

  const statusRes = await fetch(`http://127.0.0.1:${port}/api/playground/status`, { headers: { 'x-user': '7' } });
  const status = await statusRes.json();
  assert.equal(status.success, true);
  assert.equal(status.data.tokens.length, 2);

  const chatRes = await fetch(`http://127.0.0.1:${port}/api/playground/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': '7' },
    body: JSON.stringify({ tokenId: 11, input: { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] } }),
  });
  const chat = await chatRes.json();
  assert.equal(chat.success, true);
  assert.match(chat.data.text, /hi/);
  assert.ok(!JSON.stringify(chat).includes('sk-abcdef1234567890'));

  const denied = await fetch(`http://127.0.0.1:${port}/api/playground/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': '8' },
    body: JSON.stringify({ tokenId: 11, input: { model: 'm', messages: [{ role: 'user', content: 'x' }] } }),
  });
  assert.equal(denied.status, 404);
});

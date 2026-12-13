// 前后端契约测试：锁定前端必须遵守的接口约定，防止「后端加了能力、前端没接上」的断点回归。
// 这些断点曾经真实发生过：幂等键没发、token key 不一致、refunded 状态不识别、孤儿页面无路由。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FRONTEND = path.join(__dirname, '../../frontend');
const SERVER = path.join(__dirname, '../server.js');
const read = (name) => fs.readFileSync(path.join(FRONTEND, name), 'utf8');

test('submit.html 提交时携带 Idempotency-Key', () => {
  const html = read('submit.html');
  assert.match(html, /'Idempotency-Key'\s*:\s*getOrCreateIdemKey\(\)/);
  assert.match(html, /function getOrCreateIdemKey/);
  assert.match(html, /sessionStorage\.removeItem\('idemKey'\)/);
});

test('submit.html 提交时携带 Authorization（登录后订单归属用户）', () => {
  const html = read('submit.html');
  assert.match(html, /function authHeader/);
  assert.match(html, /localStorage\.getItem\('token'\)/);
  assert.match(html, /\.\.\.authHeader\(\)/);
});

test('前端统一使用 token 作为登录态 key，不再有 redeem_token', () => {
  for (const file of ['login.html', 'index.html', 'admin.html', 'account.html', 'submit.html', 'result.html']) {
    const html = read(file);
    assert.ok(!html.includes('redeem_token'), `${file} 不应再出现 redeem_token`);
  }
  assert.match(read('login.html'), /localStorage\.setItem\('token'/);
  assert.match(read('account.html'), /localStorage\.getItem\('token'\)/);
});

test('result.html 识别 refunded 终态并停止轮询', () => {
  const html = read('result.html');
  assert.match(html, /order\.status === 'refunded'/);
  assert.match(html, /stopPolling\(\)/);
  assert.match(html, /MAX_POLLS/);
});

test('result.html 查询订单时携带 token，并兼容 DB 时间格式', () => {
  const html = read('result.html');
  assert.match(html, /headers\.Authorization = 'Bearer ' \+ token/);
  assert.match(html, /s\.replace\(' ', 'T'\)/);
});

test('server.js 提供 /account 与 /admin 页面路由', () => {
  const server = fs.readFileSync(SERVER, 'utf8');
  assert.match(server, /app\.get\('\/account'/);
  assert.match(server, /app\.get\('\/admin'/);
});

test('首页提供到用户中心与后台的导航入口', () => {
  const html = read('index.html');
  assert.match(html, /href="\/account"/);
  assert.match(html, /href="\/admin"/);
  assert.match(html, /function logout/);
});

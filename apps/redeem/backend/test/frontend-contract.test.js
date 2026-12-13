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

// ===== 运营展示 + 续费 + 用量同步：后端能力必须被前端真正调用 =====
test('首页读取站点配置与公开套餐目录', () => {
  const html = read('index.html');
  assert.match(html, /fetch\('\/api\/business\/site'\)/);
  assert.match(html, /fetch\('\/api\/business\/plans'\)/);
  assert.match(html, /id="planCatalog"/);
});

test('用户中心提供令牌续费入口并调用续费接口', () => {
  const html = read('account.html');
  assert.match(html, /function toggleRecharge/);
  assert.match(html, /function doRecharge/);
  assert.match(html, /fetch\('\/api\/business\/recharge'/);
  assert.match(html, /data-recharge-mode/);
});

test('管理后台提供站点配置、展示套餐与用量同步入口', () => {
  const html = read('admin.html');
  assert.match(html, /fetch\('\/api\/business\/admin\/site'/);
  assert.match(html, /fetch\('\/api\/business\/admin\/plans'/);
  assert.match(html, /function pullUsage/);
  assert.match(html, /fetch\('\/api\/finance\/usage\/pull'/);
});

test('server.js 挂载业务路由与用量定时同步', () => {
  const server = fs.readFileSync(SERVER, 'utf8');
  assert.match(server, /app\.use\('\/api\/business'/);
  assert.match(server, /usageSync\.syncUsage\(db\)/);
  assert.match(server, /app\.use\('\/api\/inventory'/);
});

test('管理后台提供卡密库存入口并调用库存接口', () => {
  const html = read('admin.html');
  assert.match(html, /function loadInventory/);
  assert.match(html, /function exportInventory/);
  assert.match(html, /fetch\('\/api\/inventory\/codes\?'/);
  assert.match(html, /fetch\('\/api\/inventory\/export\.csv\?'/);
});

test('用户中心提供子 Key 分发面板并调用子 Key 接口', () => {
  const html = read('account.html');
  assert.match(html, /function toggleSubkeys/);
  assert.match(html, /function createSubkey/);
  assert.match(html, /function toggleSubkeyStatus/);
  assert.match(html, /function deleteSubkey/);
  assert.match(html, /fetch\(`\/api\/subkeys\/\$\{credentialId\}`/);
  assert.match(html, /data-subkey-panel/);
});

test('server.js 挂载子 Key 路由', () => {
  const server = fs.readFileSync(SERVER, 'utf8');
  assert.match(server, /app\.use\('\/api\/subkeys'/);
});

test('用户中心提供用量明细面板并调用明细接口', () => {
  const html = read('account.html');
  assert.match(html, /function loadUsageDetail/);
  assert.match(html, /fetch\(`\/api\/usage-detail\/detail/);
  assert.match(html, /fetch\('\/api\/usage-detail\/summary'/);
  assert.match(html, /usageModelFilter/);
  assert.match(html, /usageStatusFilter/);
});

test('server.js 挂载用量明细路由', () => {
  const server = fs.readFileSync(SERVER, 'utf8');
  assert.match(server, /app\.use\('\/api\/usage-detail'/);
});

test('首页提供邀请折扣下单预览入口', () => {
  const html = read('index.html');
  assert.match(html, /function previewWithInvite/);
  assert.match(html, /fetch\('\/api\/business\/order\/preview'/);
  assert.match(html, /inviteDiscountBox/);
  assert.match(html, /function renderCatalog/);
});

test('后台可配置邀请折扣', () => {
  const html = read('admin.html');
  assert.match(html, /inviteEnabled/);
  assert.match(html, /inviteDiscountPercent/);
  assert.match(html, /invite_enabled:/);
});

test('用户中心提供额度提醒设置面板并调用提醒接口', () => {
  const html = read('account.html');
  assert.match(html, /function loadReminderPrefs/);
  assert.match(html, /function saveReminderPrefs/);
  assert.match(html, /function toggleRecipient/);
  assert.match(html, /fetch\('\/api\/reminders\/prefs'/);
  assert.match(html, /fetch\('\/api\/reminders\/history'/);
  assert.match(html, /id="reminderEnabled"/);
  assert.match(html, /id="reminderThreshold"/);
  assert.match(html, /id="reminderChannel"/);
});

test('server.js 挂载提醒路由并定时扫描告警', () => {
  const server = fs.readFileSync(SERVER, 'utf8');
  assert.match(server, /app\.use\('\/api\/reminders'/);
  assert.match(server, /reminders\.processAlerts\(/);
});

test('legal.html 存在且包含三类条款 Tab', () => {
  const html = read('legal.html');
  for (const id of ['tab-terms', 'tab-privacy', 'tab-disclaimer']) {
    assert.ok(html.includes(`id="${id}"`), `legal.html 缺少 ${id}`);
  }
  assert.match(html, /showTab\('terms'/);
  assert.match(html, /showTab\('privacy'/);
  assert.match(html, /showTab\('disclaimer'/);
});

test('legal.html 含法务占位符提示与关键合规条款', () => {
  const html = read('legal.html');
  assert.match(html, /条款模板/);
  assert.match(html, /占位符/);
  // 用户协议关键条款
  assert.match(html, /账号与身份/);
  assert.match(html, /兑换、余额与退款/);
  assert.match(html, /禁止行为/);
  // 隐私政策关键条款
  assert.match(html, /信息的使用目的/);
  assert.match(html, /信息共享与第三方/);
  assert.match(html, /您的权利/);
  assert.match(html, /注销账号/);
  // 免责声明的 ToS 风险与备案提示
  assert.match(html, /订阅账号转发的风险提示/);
  assert.match(html, /备案/);
});

test('主流程页面接入协议入口：首页导航、注册声明、兑换勾选', () => {
  assert.match(read('index.html'), /href="\/legal\.html"/);
  assert.match(read('login.html'), /href="\/legal\.html"/);
  const submit = read('submit.html');
  assert.match(submit, /href="\/legal\.html"/);
  assert.match(submit, /请先阅读并同意《用户协议》与《隐私政策》/);
});

test('克制中性风皮肤 refined.css 引入全部七个页面', () => {
  for (const file of ['index.html', 'submit.html', 'result.html', 'login.html', 'account.html', 'admin.html', 'legal.html']) {
    assert.match(read(file), /href="\/refined\.css"/, `${file} 未引入 refined.css`);
  }
});

test('refined.css 覆盖渐变/毛玻璃/荧光并保留回滚注释', () => {
  const css = fs.readFileSync(path.join(FRONTEND, 'refined.css'), 'utf8');
  assert.match(css, /回滚/);
  // 背景改中性实色、去径向渐变
  assert.match(css, /background-image:\s*none\s*!important/);
  // 去毛玻璃
  assert.match(css, /backdrop-filter:\s*none\s*!important/);
  // 主按钮去渐变发光
  assert.match(css, /\.btn-primary[\s\S]*background-image:\s*none\s*!important/);
  assert.match(css, /\.btn-primary:hover[\s\S]*transform:\s*none\s*!important/);
  // 低饱和绿强调色
  assert.match(css, /--rf-accent:\s*#3fb56b/);
});

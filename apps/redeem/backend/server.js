require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const redeemRoutes = require('./routes/redeem');
const adminRoutes = require('./routes/admin');
const channelRoutes = require('./routes/channel');
const authRoutes = require('./routes/auth');
const { requireAuth, requireAdmin } = authRoutes;
const createAccountRouter = require('./routes/account');
const createFinanceRouter = require('./routes/finance');
const createCommerceRouter = require('./routes/commerce');
const createCommerceAdminRouter = require('./routes/commerce-admin');
const createPaymentRouter = require('./routes/payment');
const createRelayGatewayRouter = require('./routes/relay-gateway');
const createRelayAdminRouter = require('./routes/relay-admin');
const createRelayUserRouter = require('./routes/relay-user');
const relayStore = require('./services/relay-store');
const paymentService = require('./services/payment-service');
const commerce = require('./services/commerce');
const notifier = require('./services/notifier');
const { wireAutoIssue } = require('./services/auto-issue');
const createBusinessRouter = require('./routes/business');
const createInventoryRouter = require('./routes/inventory');
const createSubkeyRouter = require('./routes/subkeys');
const createUsageDetailRouter = require('./routes/usage-detail');
const createWorkspaceRouter = require('./routes/workspaces');
const createReminderRouter = require('./routes/reminders');
const createOpsRouter = require('./routes/ops');
const createStewardRouter = require('./routes/steward');
const { createPlayground } = require('./services/playground');
const createPlaygroundRouter = require('./routes/playground');
const localizationLedger = require('./services/localization-ledger');
const createLocalizationCostRouter = require('./routes/localization-cost');
const createRenewalsRouter = require('./routes/renewals');
const business = require('./services/business-store');
const reminders = require('./services/reminder-store');
const usageLedger = require('./services/usage-ledger');
const subkeys = require('./services/subkey-store');
const credentials = require('./services/credential-store');
const oneapi = require('./services/oneapi-client');
const db = require('./db');

const app = express();

// Initialize database + 引导创建管理员（由环境变量提供，幂等）
db.initDatabase();
db.ensureBootstrapAdmin();
db.cleanStaleIdempotency();
business.initDatabase(); // 运营展示 + 充值续费（独立 DB）
commerce.initCommerce(db); // 商务域：订阅/钱包/邀请/退款台账 + 订单结算挂接
paymentService.init(); // 支付域：支付宝支付单账本
relayStore.initDatabase(); // 反代域：账号池/网关 key/用量（无账号时网关不可用）
// 启动时回收僵尸订单，并每 10 分钟巡检一次，避免卡密被永久占用
const STALE_MIN = Number(process.env.STALE_ORDER_MINUTES) || 30;
const recovered = db.recoverStaleOrders(STALE_MIN);
if (recovered) console.log(`[recovery] 已回收 ${recovered} 笔超时订单`);
setInterval(() => {
  try {
    const n = db.recoverStaleOrders(STALE_MIN);
    db.cleanStaleIdempotency();
    if (n) console.log(`[recovery] 定时回收 ${n} 笔超时订单`);
  } catch (error) {
    console.error('[recovery] 回收失败:', error.message);
  }
}, 10 * 60_000).unref();
// 商务域定时：订阅过期扫描 + 通知队列 flush（网络调用不阻塞主流程）
setInterval(() => {
  try {
    const n = commerce.expireSubscriptions();
    if (n) console.log(`[commerce] ${n} 个订阅到期`);
  } catch (error) {
    console.error('[commerce] 订阅过期扫描失败:', error.message);
  }
  // 额度提醒：把低额度/耗尽告警触达用户（一次性闩锁去重），再统一 flush 通知队列
  try {
    const r = reminders.processAlerts({ usageLedger, cdb: cdbForInvite, notifier });
    if (r.notified) console.log(`[reminder] 已触达 ${r.notified} 条额度告警`);
  } catch (error) {
    console.error('[reminder] 告警扫描失败:', error.message);
  }
  notifier.processNotifications().catch((error) =>
    console.error('[notify] 队列处理失败:', error.message)
  );
}, 60_000).unref();
// 用量自动回拉：每 10 分钟从 One API 拉取消费日志进成本账本（闭环毛利看板）
const usageSync = require('./services/usage-sync');
const USAGE_SYNC_MIN = Number(process.env.USAGE_SYNC_MINUTES) || 10;
setInterval(() => {
  usageSync.syncUsage(db).then((r) => {
    if (r.ingested) console.log(`[usage-sync] 回拉 ${r.ingested} 条用量，成本 ${r.costCents} 分`);
  }).catch((error) => console.error('[usage-sync] 回拉失败:', error.message));
}, USAGE_SYNC_MIN * 60_000).unref();
const PORT = process.env.PORT || 3000;

// Middleware —— CORS 白名单：默认仅同源，可通过 ALLOWED_ORIGINS 逗号分隔放行
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({
  origin(origin, callback) {
    if (!origin || allowedOrigins.includes(origin)) return callback(null, true);
    callback(new Error('CORS: 来源未被允许'));
  }
}));
// 反代网关入口：必须在 express.json() 之前挂载，才能拿到原始请求体做字节级转发
app.use('/v1', createRelayGatewayRouter());
app.use('/oauth', createRelayGatewayRouter());

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '../frontend')));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/redeem', redeemRoutes);
// 渠道负载均衡选路（自包含 router，管理员鉴权）——放在 /api/admin 之前避免通配冲突
app.use('/api/admin/channel-selector', requireAuth, requireAdmin, require('./routes/channel-selector'));
// 批量兑换任务（自包含 router，管理员鉴权，默认预演不发货）
app.use('/api/admin/batch-redeem', requireAuth, requireAdmin, require('./routes/batch-redeem'));
// 多维运营统计趋势（自包含 router，管理员鉴权，admin 之前）
app.use('/api/admin/stats-trend', requireAuth, requireAdmin, require('./routes/stats-trend'));
// 订阅额度周期重置分析（自包含 router，管理员鉴权，admin 之前）
app.use('/api/admin/quota-reset', requireAuth, requireAdmin, require('./routes/quota-reset'));
app.use('/api/admin', adminRoutes);
app.use('/api/channel', channelRoutes);
// 用户中心 + One API 令牌自动发放（新增能力，独立于上游兑换流程）
app.use('/api/account', createAccountRouter({ db, requireAuth, requireAdmin }));
// 令牌额度闭环 + 财务对账导出（独立于 commerce 的用户消费用量）
app.use('/api/finance', createFinanceRouter({ db, requireAuth, requireAdmin }));
// 商务域：用户侧 + 管理侧
app.use('/api/commerce', createCommerceRouter({ db, requireAuth }));
app.use('/api/commerce-admin', createCommerceAdminRouter({ db, requireAuth, requireAdmin }));
// 支付宝支付：异步通知免登录（内部按验签鉴权），其余接口需登录
app.use('/api/payment', createPaymentRouter({ requireAuth, requireAdmin }));
// 反代管理：OAuth 授权、账号池、网关 key、用量
app.use('/api/relay-admin', createRelayAdminRouter({ requireAuth, requireAdmin, db }));
// 反代用户侧：查看「我」的网关 key 与用量（只读，按登录身份归属）
app.use('/api/relay-user', createRelayUserRouter({ requireAuth }));
// 运营展示 + 充值续费（套餐目录/站点配置/已有令牌续费）
// 邀请码解析器：下单预览时反查邀请人 user_id。commerce 未初始化邀请表时安全降级。
const cdbForInvite = require('./services/commerce-db');
const resolveInvite = (code) => {
  try {
    return cdbForInvite.db.prepare('SELECT user_id AS inviterUserId FROM user_profiles WHERE invite_code = ?')
      .get(String(code || '').toUpperCase()) || null;
  } catch (_) { return null; }
};
app.use('/api/business', createBusinessRouter({ db, business, requireAuth, requireAdmin, resolveInvite }));
// 卡密库存：筛选/分页/汇总/CSV 导出
app.use('/api/inventory', createInventoryRouter({ db, requireAuth, requireAdmin }));
app.use('/api/subkeys', createSubkeyRouter({ db, requireAuth, oneapi, credentials, subkeys }));
app.use('/api/usage-detail', createUsageDetailRouter({ requireAuth, usageSync }));
app.use('/api/reminders', createReminderRouter({ requireAuth, requireAdmin, reminders, usageLedger, cdb: cdbForInvite, notifier }));
app.use('/api/workspaces', createWorkspaceRouter({ requireAuth, requireAdmin }));
app.use('/api/ops', createOpsRouter({ requireAuth, requireAdmin }));
app.use('/api/steward', createStewardRouter({ requireAuth, requireAdmin }));
const playground = createPlayground({ credentials });
app.use('/api/playground', createPlaygroundRouter({ requireAuth, playground }));
app.use('/api/localization-cost', createLocalizationCostRouter({ requireAuth, ledger: localizationLedger }));
// 自动续费：默认不注入 chargeFn，任何请求都只会 dry-run，不产生真实扣款。
app.use('/api/renewals', createRenewalsRouter({ requireAuth, requireAdmin }));
wireAutoIssue(db);

// Serve frontend pages
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/index.html'));
});

app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/login.html'));
});

app.get('/submit', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/submit.html'));
});

app.get('/result', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/result.html'));
});

app.get('/account', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/account.html'));
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/admin.html'));
});

app.get('/portal', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/portal.html'));
});

// 统一工作台：后端代查本机产品状态，避免浏览器跨域限制；10 秒缓存防止频繁探测。
const PORTAL_PRODUCTS = [
  { id: 'polaris', name: 'Polaris 量化看板', url: 'http://127.0.0.1:5175/' },
  { id: 'sirius', name: 'Sirius 面试助手', url: 'http://127.0.0.1:5173/' },
  { id: 'lyra', name: 'Lyra 短剧工坊', url: 'http://127.0.0.1:5180/' },
  { id: 'aquila', name: 'Aquila 实时翻译', url: 'http://127.0.0.1:8002/health' },
  { id: 'bootes', name: 'Bootes 兑换中心', url: 'http://127.0.0.1:3000/health' }
];
let portalStatusCache = { at: 0, data: [] };
app.get('/api/portal/status', async (req, res) => {
  if (Date.now() - portalStatusCache.at < 10_000) {
    return res.json({ success: true, data: portalStatusCache.data, cached: true });
  }
  const data = await Promise.all(PORTAL_PRODUCTS.map(async (product) => {
    const started = Date.now();
    try {
      const response = await fetch(product.url, { signal: AbortSignal.timeout(2500) });
      return { ...product, status: response.ok ? 'online' : 'offline', latencyMs: Date.now() - started };
    } catch (_) {
      return { ...product, status: 'offline', latencyMs: null };
    }
  }));
  portalStatusCache = { at: Date.now(), data };
  res.json({ success: true, data, cached: false });
});

app.get('/workspaces', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/workspaces.html'));
});

app.get('/playground', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/playground.html'));
});

app.get('/renewals', (req, res) => {
  res.sendFile(path.join(__dirname, '../frontend/renewals.html'));
});

// Health check：公开请求只返回最小探活信息（避免泄露积压/通道等内部数据）；
// 携带管理员 Bearer token 时返回完整快照，供运维监控接入。
app.get('/health', (req, res) => {
  try {
    const base = { status: 'ok', timestamp: new Date().toISOString() };
    const auth = req.headers.authorization;
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
    const session = token ? db.getSession(token) : null;
    if (session && session.role === 'admin') {
      return res.json({ ...base, ...db.getHealthSnapshot() });
    }
    return res.json(base);
  } catch (error) {
    res.status(503).json({ status: 'error', error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`兑换系统服务已启动: http://localhost:${PORT}`);
  console.log(`管理后台: http://localhost:${PORT}/api/admin/stats`);
});

module.exports = app;
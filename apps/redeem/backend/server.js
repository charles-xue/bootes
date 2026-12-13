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
const { wireAutoIssue } = require('./services/auto-issue');
const db = require('./db');

const app = express();

// Initialize database + 引导创建管理员（由环境变量提供，幂等）
db.initDatabase();
db.ensureBootstrapAdmin();
db.cleanStaleIdempotency();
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
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, '../frontend')));

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/redeem', redeemRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/channel', channelRoutes);
// 用户中心 + One API 令牌自动发放（新增能力，独立于上游兑换流程）
app.use('/api/account', createAccountRouter({ db, requireAuth, requireAdmin }));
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
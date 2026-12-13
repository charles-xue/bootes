require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');

const redeemRoutes = require('./routes/redeem');
const adminRoutes = require('./routes/admin');
const channelRoutes = require('./routes/channel');
const authRoutes = require('./routes/auth');
const db = require('./db');

const app = express();

// Initialize database + 引导创建管理员（由环境变量提供，幂等）
db.initDatabase();
db.ensureBootstrapAdmin();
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

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`兑换系统服务已启动: http://localhost:${PORT}`);
  console.log(`管理后台: http://localhost:${PORT}/api/admin/stats`);
});

module.exports = app;
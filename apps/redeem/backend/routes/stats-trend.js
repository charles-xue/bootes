'use strict';

// 多维运营统计趋势端点。新增文件，不改 admin.js / server.js（并行会话占用中）。
// 接线：在 server.js 的 /api/admin 通配之前加
//   app.use('/api/admin/stats-trend', requireAuth, requireAdmin, require('./routes/stats-trend'));
// 本 router 假设外层已挂 requireAuth + requireAdmin。分析逻辑在 services/stats-trend.js（纯函数）。

const express = require('express');
const router = express.Router();
const db = require('../db');
const { analyzeTrend } = require('../services/stats-trend');

// 取最近的订单样本做趋势分析（上限 500，避免一次性拉全库）。
function loadOrders() {
  const rows = db.getOrders(500, 0) || [];
  return rows;
}

router.get('/overview', (_req, res) => {
  try {
    const orders = loadOrders();
    res.json({ success: true, ...analyzeTrend(orders) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/daily', (req, res) => {
  try {
    const result = analyzeTrend(loadOrders());
    const days = Number.parseInt(req.query.days, 10);
    const daily = Number.isFinite(days) && days > 0 ? result.daily.slice(-days) : result.daily;
    res.json({ success: true, daily, overall: result.overall });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

router.get('/breakdown', (req, res) => {
  try {
    const result = analyzeTrend(loadOrders());
    res.json({
      success: true,
      products: result.products,
      users: result.users,
      channels: result.channels,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;

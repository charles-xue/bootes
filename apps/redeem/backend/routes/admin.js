const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth, requireAdmin } = require('./auth');

// 所有管理接口需要登录 + 管理员权限
router.use(requireAuth, requireAdmin);

// Get statistics
router.get('/stats', (req, res) => {
  try {
    const stats = db.getStats();
    const recentOrders = db.getOrders(10, 0);
    
    res.json({
      success: true,
      data: {
        stats,
        recentOrders
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all orders（分页参数做上限约束，防止一次性拉取全库）
router.get('/orders', (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 200));
    const offset = (page - 1) * limit;

    const orders = db.getOrders(limit, offset);
    const stats = db.getStats();

    res.json({
      success: true,
      data: {
        orders,
        pagination: {
          page,
          limit,
          total: stats.total_orders
        }
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 分析数据：按日趋势 + 分产品聚合 + 通道健康度（借鉴竞品的管理员分析界面）
router.get('/analytics', (req, res) => {
  try {
    const days = Math.max(1, Math.min(parseInt(req.query.days, 10) || 7, 90));
    res.json({
      success: true,
      data: {
        daily: db.getDailyStats(days),
        products: db.getProductStats(),
        channels: db.getChannelHealth()
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 订单状态流转审计轨迹
router.get('/orders/:orderId/events', (req, res) => {
  try {
    const events = db.getOrderEvents(req.params.orderId);
    if (!events.length && !db.getOrder(req.params.orderId)) {
      return res.status(404).json({ error: '订单不存在' });
    }
    res.json({ success: true, data: events });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Generate redeem codes
router.post('/codes/generate', (req, res) => {
  try {
    const { count, type, productName, price } = req.body;
    
    if (!count || !type || !productName || !price) {
      return res.status(400).json({ error: '缺少必要参数' });
    }
    
    const codes = db.generateCodes(count, type, productName, price);
    
    res.json({
      success: true,
      data: {
        count: codes.length,
        codes: codes.map(c => c.code)
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get all channels
router.get('/channels', (req, res) => {
  try {
    const channels = db.getChannels();
    res.json({
      success: true,
      data: channels
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Add channel
router.post('/channels', (req, res) => {
  try {
    const { name, type, config } = req.body;
    
    if (!name || !type) {
      return res.status(400).json({ error: '缺少必要参数' });
    }
    
    db.addChannel(name, type, config || {});
    
    res.json({
      success: true,
      message: '通道添加成功'
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
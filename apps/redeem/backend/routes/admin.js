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

// Get all orders
router.get('/orders', (req, res) => {
  try {
    const { page = 1, limit = 50 } = req.query;
    const offset = (page - 1) * limit;
    
    const orders = db.getOrders(parseInt(limit), offset);
    const stats = db.getStats();
    
    res.json({
      success: true,
      data: {
        orders,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total: stats.total_orders
        }
      }
    });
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
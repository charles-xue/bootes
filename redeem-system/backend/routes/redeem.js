const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireAuth } = require('./auth');

// Verify redeem code
router.post('/verify', (req, res) => {
  try {
    const { code } = req.body;
    
    if (!code) {
      return res.status(400).json({ error: '请输入卡密' });
    }
    
    const codeInfo = db.verifyCode(code.toUpperCase());
    
    if (!codeInfo) {
      return res.status(404).json({ error: '卡密无效或已被使用' });
    }
    
    res.json({
      success: true,
      data: {
        code: codeInfo.code,
        productName: codeInfo.product_name,
        price: codeInfo.price,
        type: codeInfo.type
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Submit session for redemption
router.post('/submit', async (req, res) => {
  try {
    const { code, session, email } = req.body;
    
    if (!code || !session || !email) {
      return res.status(400).json({ error: '缺少必要参数' });
    }
    
    // Create order
    const orderResult = db.createOrder({
      code: code.toUpperCase(),
      session,
      email,
      channel: 'default'
    });
    
    // TODO: Trigger channel recharge process
    // This will be handled by the channel service
    
    res.json({
      success: true,
      data: {
        orderId: orderResult.orderId,
        productName: orderResult.productName
      }
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Check order status
router.get('/status/:orderId', (req, res) => {
  try {
    const { orderId } = req.params;
    const order = db.getOrder(orderId);
    
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
    
    res.json({
      success: true,
      data: {
        orderId: order.order_id,
        status: order.status,
        targetPlan: order.target_plan,
        errorMessage: order.error_message,
        createdAt: order.created_at,
        updatedAt: order.updated_at,
        completedAt: order.completed_at
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get account info from session
router.post('/check-account', async (req, res) => {
  try {
    const { session } = req.body;
    
    if (!session) {
      return res.status(400).json({ error: '请提供 Session 信息' });
    }
    
    // Parse session JSON
    let sessionData;
    try {
      sessionData = typeof session === 'string' ? JSON.parse(session) : session;
    } catch (e) {
      return res.status(400).json({ error: 'Session 格式无效' });
    }
    
    // TODO: Call ChatGPT API to verify session and get account info
    // For now, return mock data
    const mockAccount = {
      email: sessionData.email || 'user@example.com',
      currentPlan: 'free',
      expiresAt: null
    };
    
    res.json({
      success: true,
      data: mockAccount
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
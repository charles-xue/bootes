const express = require('express');
const router = express.Router();
const db = require('../db');

// Process order via channel
router.post('/process/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { channelName } = req.body;
    
    const order = db.getOrder(orderId);
    if (!order) {
      return res.status(404).json({ error: '订单不存在' });
    }
    
    // Get available channels
    const channels = db.getChannels();
    let selectedChannel;
    
    if (channelName) {
      selectedChannel = channels.find(c => c.name === channelName);
    } else {
      // Select channel based on product type
      selectedChannel = channels.find(c => c.type === 'chatgpt') || channels[0];
    }
    
    if (!selectedChannel) {
      return res.status(400).json({ error: '没有可用的充值通道' });
    }
    
    try {
      // Process recharge through selected channel
      const result = await processRecharge(order, selectedChannel);
      
      // Update order status
      if (result.success) {
        db.updateOrderStatus(orderId, 'completed');
      } else {
        db.updateOrderStatus(orderId, 'failed', result.error);
      }
      
      res.json({
        success: true,
        data: result
      });
    } catch (error) {
      db.updateOrderStatus(orderId, 'failed', error.message);
      throw error;
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

async function processRecharge(order, channel) {
  const channelConfig = JSON.parse(channel.config || '{}');
  
  // TODO: Implement actual recharge logic for different channels
  // This is where you integrate with Philippines recharge API, OpenAI API, etc.
  
  // Mock implementation for now
  console.log(`Processing order ${order.order_id} via channel: ${channel.name}`);
  console.log(`Target plan: ${order.target_plan}`);
  console.log(`Account email: ${order.account_email}`);
  console.log(`Channel config:`, channelConfig);
  
  // Simulate processing time
  await new Promise(resolve => setTimeout(resolve, 2000));
  
  // Random success/failure for demo
  const successRate = 0.8;
  const isSuccess = Math.random() < successRate;
  
  if (isSuccess) {
    return {
      success: true,
      message: '充值成功',
      data: {
        orderId: order.order_id,
        completedAt: new Date().toISOString()
      }
    };
  } else {
    return {
      success: false,
      error: '充值失败：系统繁忙，请稍后重试',
      data: {
        orderId: order.order_id
      }
    };
  }
}

module.exports = router;
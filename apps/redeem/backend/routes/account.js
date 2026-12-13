'use strict';

// 用户中心 + One API 令牌自动发放（独立路由，避免触碰并行会话正在编辑的文件）。
// 挂载方式：app.use('/api/account', require('./routes/account')({ db, requireAuth, requireAdmin }));

const express = require('express');
const oneapi = require('../services/oneapi-client');
const credentials = require('../services/credential-store');
const { autoIssueOnCompletion, wireAutoIssue } = require('../services/auto-issue');

// 工厂函数：注入主系统的 db 与鉴权中间件，保持模块独立、可测试。
module.exports = function createAccountRouter({ db, requireAuth, requireAdmin }) {
  const router = express.Router();

  // 用户中心：我的订单 + 我拿到的令牌凭据（必须登录，按 owner 过滤）
  router.get('/me', requireAuth, (req, res) => {
    try {
      const user = req.user;
      // 归属只认 user_id（服务端下单时从登录态绑定）。
      // 不可用 account_email 匹配：它是充值目标邮箱、由用户自填且注册不验邮箱，
      // 用它做归属会让攻击者注册受害者邮箱读取他人订单与 API key。
      const orders = (db.getOrders(200, 0) || []).filter(
        (o) => o.user_id === user.id
      );
      const creds = credentials.listForUser(user.id);
      // 不回传 user_session（可能含第三方会话凭证）
      const safeOrders = orders.map((o) => ({
        orderId: o.order_id,
        status: o.status,
        productName: o.product_name,
        targetPlan: o.target_plan,
        attempts: o.attempts,
        createdAt: o.created_at,
        completedAt: o.completed_at,
      }));
      res.json({
        success: true,
        data: {
          user: { id: user.id, username: user.username, email: user.email },
          orders: safeOrders,
          credentials: creds,
        },
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // 按订单号查询令牌（登录用户只能查自己的）
  router.get('/credentials/:orderId', requireAuth, (req, res) => {
    try {
      const order = db.getOrder(req.params.orderId);
      if (!order) return res.status(404).json({ error: '订单不存在' });
      const user = req.user;
      // 同上：仅按 user_id 归属，管理员可全局查看
      const isOwner = Boolean(order.user_id && order.user_id === user.id);
      if (!isOwner && user.role !== 'admin') {
        return res.status(403).json({ error: '无权查看该订单的凭据' });
      }
      res.json({ success: true, data: credentials.listForOrder(req.params.orderId) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // 发放状态：管理端可看是否已配置真实 One API
  router.get('/oneapi/status', requireAuth, requireAdmin, (req, res) => {
    res.json({
      success: true,
      data: {
        configured: oneapi.isConfigured(),
        baseUrl: oneapi.configFromEnv().baseUrl || null,
        issuedCount: credentials.countIssued(),
      },
    });
  });

  // 管理员：对已完成的订单补发令牌（真实发货闭环）
  router.post('/oneapi/issue/:orderId', requireAuth, requireAdmin, async (req, res) => {
    try {
      const order = db.getOrder(req.params.orderId);
      if (!order) return res.status(404).json({ error: '订单不存在' });
      if (order.status !== 'completed') {
        return res.status(409).json({ error: '仅已完成订单可发放令牌' });
      }
      if (!oneapi.isConfigured()) {
        return res.status(503).json({ error: 'One API 未配置，请设置 ONEAPI_* 环境变量' });
      }
      const { quota, expiredTime, models } = req.body || {};
      const issued = await oneapi.createToken({
        name: `redeem:${order.order_id.slice(0, 8)}`,
        remainQuota: quota,
        expiredTime,
        models,
      });
      credentials.issue({
        orderId: order.order_id,
        userId: order.user_id,
        email: order.account_email,
        apiKey: issued.key,
        tokenId: issued.tokenId,
        tokenName: issued.name,
        remainQuota: issued.remainQuota,
      });
      res.json({ success: true, data: { ...issued, orderId: order.order_id } });
    } catch (error) {
      // 发放失败落审计，便于对账
      if (req.params.orderId) {
        credentials.markFailed({ orderId: req.params.orderId, error: error.message });
      }
      res.status(502).json({ error: error.message });
    }
  });

  router.autoIssueOnCompletion = autoIssueOnCompletion;
  router.wireAutoIssue = () => wireAutoIssue(db);
  return router;
};

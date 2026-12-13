'use strict';

// 运营展示 + 充值续费路由（工厂注入依赖，独立可测）。
// 归属只认服务端登录态 user_id；邀请/钱包/用量账本由并行会话的 commerce/finance 模块负责。

const express = require('express');
const oneapi = require('../services/oneapi-client');
const credentials = require('../services/credential-store');

module.exports = function createBusinessRouter({ db, business, requireAuth, requireAdmin, resolveInvite }) {
  const router = express.Router();

  // ---------- 公开：套餐目录 + 站点配置 ----------
  router.get('/plans', (req, res) => {
    try {
      res.json({ success: true, data: business.listPlans({ onlyEnabled: true }) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get('/site', (req, res) => {
    try {
      res.json({ success: true, data: business.getSiteConfig({ publicOnly: true }) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // 下单预览（对标 sub2api-relay /api/orders/preview）：填邀请码实时看折后价。
  // 公开接口（下单前)；带 userId 时校验「不能用自己邀请码」。
  router.post('/order/preview', (req, res) => {
    try {
      const { planCode, inviteCode } = req.body || {};
      // 登录用户传自己的 id 用于自邀请校验；未登录不做该校验（下单时会再验）
      let userId = null;
      const auth = req.headers.authorization;
      if (auth?.startsWith('Bearer ')) {
        const session = db.getSession(auth.slice(7));
        if (session) userId = session.user_id;
      }
      const result = business.previewOrder({
        planCode, inviteCode, userId, resolveInvite,
      });
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // ---------- 管理员：套餐 CRUD + 站点配置 ----------
  router.get('/admin/plans', requireAuth, requireAdmin, (req, res) => {
    res.json({ success: true, data: business.listPlans({ onlyEnabled: false }) });
  });

  router.post('/admin/plans', requireAuth, requireAdmin, (req, res) => {
    try {
      res.json({ success: true, data: business.createPlan(req.body) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.put('/admin/plans/:code', requireAuth, requireAdmin, (req, res) => {
    try {
      res.json({ success: true, data: business.updatePlan(req.params.code, req.body) });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.delete('/admin/plans/:code', requireAuth, requireAdmin, (req, res) => {
    try {
      res.json({ success: business.deletePlan(req.params.code) });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.put('/admin/site', requireAuth, requireAdmin, (req, res) => {
    try {
      res.json({ success: true, data: { updated: business.setSiteConfig(req.body) } });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // ---------- 充值续费 ----------
  // 用新卡密对已有令牌续费：叠加额度 / 延长时长 / 覆盖。
  // 与「新购」共用卡密原子领取与退卡机制，避免重复消费。
  router.post('/recharge', requireAuth, async (req, res) => {
    try {
      const { code, credentialId, mode = 'boost_quota' } = req.body || {};
      if (!code || !credentialId) {
        return res.status(400).json({ error: '缺少卡密或目标令牌' });
      }
      if (!['boost_quota', 'extend_duration', 'overwrite'].includes(mode)) {
        return res.status(400).json({ error: '不支持的续费模式' });
      }

      // 归属：令牌必须属于当前登录用户（管理员可代操作）。
      const mine = credentials.listForUser(req.user.id).find((c) => c.id === Number(credentialId));
      const target = mine || (req.user.role === 'admin'
        ? credentials.db.prepare('SELECT * FROM credentials WHERE id = ?').get(Number(credentialId))
        : null);
      if (!target) return res.status(404).json({ error: '令牌不存在或不属于当前用户' });
      if (target.status !== 'issued' || !target.api_key) {
        return res.status(409).json({ error: '该令牌当前不可续费' });
      }

      // 卡密有效性 + 套餐映射：按卡密 type 找套餐，找不到则用卡面价折算额度。
      const upper = String(code).toUpperCase();
      const codeInfo = db.verifyCode(upper);
      if (!codeInfo) return res.status(404).json({ error: '卡密无效或已被使用' });
      const plan = business.getPlan(codeInfo.type);

      const addedQuota = plan?.quota
        ? Number(plan.quota)
        : Math.max(1, Math.round((Number(codeInfo.price) || 0) * 10000));
      const addedDays = plan?.duration_days ? Number(plan.duration_days) : 0;
      if (mode === 'boost_quota' && addedQuota <= 0) {
        return res.status(400).json({ error: '该卡密不含可叠加的额度' });
      }
      if (mode === 'extend_duration' && addedDays <= 0) {
        return res.status(400).json({ error: '该卡密不含可延长的有效期' });
      }
      if (!oneapi.isConfigured()) {
        return res.status(503).json({ error: 'One API 未配置，无法续费真实令牌' });
      }

      // 原子领取卡密并建单（失败自动退卡）。
      const orderResult = db.createOrder({
        code: upper,
        session: JSON.stringify({ credentialId, mode }),
        email: req.user.email || '',
        channel: 'recharge',
        userId: req.user.id,
      });
      const orderId = orderResult.orderId;
      business.createRecharge({
        orderId, userId: req.user.id, credentialId: target.id, mode, addedQuota, addedDays,
      });

      try {
        let remainQuota = Number(target.remain_quota) || 0;
        let expiredTime = -1; // -1 = 永不过期
        if (mode === 'boost_quota') remainQuota += addedQuota;
        if (mode === 'overwrite') remainQuota = addedQuota;
        if (mode === 'extend_duration' || addedDays > 0) {
          expiredTime = Math.floor(Date.now() / 1000) + addedDays * 86400;
        }

        await oneapi.updateToken({
          id: target.token_id,
          name: target.token_name || `redeem:${orderId.slice(0, 8)}`,
          remainQuota,
          expiredTime,
        });

        credentials.issue({
          orderId,
          userId: req.user.id,
          email: req.user.email,
          apiKey: target.api_key,
          tokenId: target.token_id,
          tokenName: target.token_name,
          remainQuota,
        });
        db.updateOrderStatus(orderId, 'completed', null, 'recharge');
        business.updateRecharge(orderId, 'completed');
        res.json({
          success: true,
          data: { orderId, mode, addedQuota, addedDays, remainQuota, expiredTime },
        });
      } catch (error) {
        db.updateOrderStatus(orderId, 'failed', error.message, 'recharge');
        db.refundCode(orderId, error.message);
        business.updateRecharge(orderId, 'failed', error.message);
        res.status(502).json({ error: `续费失败，卡密已退回: ${error.message}` });
      }
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/recharge/me', requireAuth, (req, res) => {
    res.json({ success: true, data: business.listRecharges(req.user.id) });
  });

  return router;
};

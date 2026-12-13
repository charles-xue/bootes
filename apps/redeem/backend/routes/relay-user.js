'use strict';

// 用户侧反代网关只读接口：查看管理员发给「我」的网关 key 与我的调用用量。
// 归属只认登录态 req.user.id，绝不接收 query/body 传来的 userId（防越权）。
// 创建/启停 key 属于管理员发卡动作，仍在 relay-admin 路由里。

const express = require('express');
const relay = require('../services/relay-store');
const oauth = require('../services/oauth-core');

module.exports = function createRelayUserRouter({ requireAuth }) {
  const router = express.Router();
  router.use(requireAuth);

  // 我的网关能力概览
  router.get('/overview', (req, res) => {
    const userId = req.user.id;
    const keys = relay.listGatewayKeys(userId);
    const summary = relay.usageSummary(userId) || {};
    res.json({
      success: true,
      data: {
        keys,
        keyCount: keys.length,
        totalQuota: keys.reduce((sum, k) => sum + (k.quota || 0), 0),
        totalUsed: keys.reduce((sum, k) => sum + (k.used || 0), 0),
        requests: summary.requests || 0,
        tokens: summary.tokens || 0,
        costCents: summary.cost_cents || 0,
        // 网关是否真的能转发取决于管理员是否配置了上游账号；如实告知，避免用户误以为买了就能用
        gatewayReady: relay.listAccounts().some(a => a.status === 'active')
      }
    });
  });

  // 我的用量明细（按登录身份过滤，limit 有上限）
  router.get('/usage', (req, res) => {
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 50, 200));
    res.json({
      success: true,
      data: {
        list: relay.listUsage(req.user.id, limit),
        summary: relay.usageSummary(req.user.id) || {}
      }
    });
  });

  // 网关调用方式说明（静态文案，前端直接展示）
  router.get('/help', (req, res) => {
    res.json({
      success: true,
      data: {
        enabled: !oauth.isMock() && oauth.isConfigured(),
        endpoints: ['/relay/v1/models', '/relay/v1/chat/completions'],
        authHeader: 'Authorization: Bearer <你的网关 key>',
        note: '网关 key 由管理员发放。未配置上游账号时网关不转发任何请求。'
      }
    });
  });

  return router;
};

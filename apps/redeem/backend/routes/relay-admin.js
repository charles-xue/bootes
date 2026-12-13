'use strict';

// 反代管理路由：OAuth 授权入口、账号池管理、网关 key 管理、用量查询。
// 全部需要管理员权限（OAuth callback 除外，在 gateway 路由里单独公开）。

const express = require('express');
const relay = require('../services/relay-store');
const oauth = require('../services/oauth-core');

module.exports = function createRelayAdminRouter({ requireAuth, requireAdmin, db }) {
  const router = express.Router();
  router.use(requireAuth, requireAdmin);

  // 能力状态
  router.get('/status', (req, res) => {
    res.json({
      success: true,
      data: {
        oauthConfigured: oauth.isConfigured(),
        mock: oauth.isMock(),
        accounts: relay.listAccounts().length,
        notice: '订阅账号反代可能违反上游服务条款，请自行评估合规风险（docs/RELAY-COMPLIANCE.md）'
      }
    });
  });

  // 生成 OAuth 授权 URL：返回 url + state，前端引导用户到官方页面授权
  router.post('/oauth/authorize-url', (req, res) => {
    try {
      const platform = String(req.body?.platform || 'openai');
      const pkce = oauth.generatePkce();
      const state = oauth.generateState();
      relay.saveAuthSession({ state, codeVerifier: pkce.verifier, platform });
      const url = oauth.buildAuthorizeUrl({ state, codeChallenge: pkce.challenge });
      res.json({
        success: true,
        data: { url, state, mock: oauth.isMock(), expiresInMinutes: 10 }
      });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // 账号池列表（不含明文 token）
  router.get('/accounts', (req, res) => {
    res.json({ success: true, data: relay.listAccounts() });
  });

  // 手动添加/更新账号 token（用于已有 refresh_token 的迁移场景）
  router.post('/accounts', (req, res) => {
    try {
      const { name, platform, baseUrl, accessToken, refreshToken, tokenExpiresAt,
        groups, models, priority } = req.body || {};
      if (!name || !platform || !accessToken) throw new Error('缺少 name / platform / accessToken');
      const id = relay.upsertAccount({
        id: req.body.id, name, platform, baseUrl, accessToken, refreshToken,
        tokenExpiresAt, groups, models, priority
      });
      res.json({ success: true, data: { id } });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.post('/accounts/:id/status', (req, res) => {
    try {
      relay.setStatus(req.params.id, req.body?.status);
      res.json({ success: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // 网关 key 管理：管理员给用户发 key
  router.post('/keys', (req, res) => {
    try {
      const { userId, name, quota } = req.body || {};
      const result = relay.createGatewayKey({ userId, name, quota });
      res.json({
        success: true,
        data: { ...result, note: '明文 key 仅本次返回，请妥善保存' }
      });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  router.get('/keys', (req, res) => {
    const userId = req.query.userId ? Number(req.query.userId) : null;
    if (!userId) return res.status(400).json({ error: '请指定 userId' });
    res.json({ success: true, data: relay.listGatewayKeys(userId) });
  });

  router.post('/keys/:id/status', (req, res) => {
    try {
      relay.setGatewayKeyStatus(req.params.id, req.body?.status);
      res.json({ success: true });
    } catch (error) {
      res.status(400).json({ error: error.message });
    }
  });

  // 网关用量汇总（管理员可按 user 查）
  router.get('/usage', (req, res) => {
    const userId = req.query.userId ? Number(req.query.userId) : null;
    if (!userId) return res.status(400).json({ error: '请指定 userId' });
    res.json({
      success: true,
      data: { list: relay.listUsage(userId, req.query.limit), summary: relay.usageSummary(userId) }
    });
  });

  return router;
};

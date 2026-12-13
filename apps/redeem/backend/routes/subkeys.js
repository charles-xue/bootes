'use strict';

// 子 Key 分发路由（对标 sub2api-relay 的 /api/redeem/:cdk/api-keys）。
// 挂载：app.use('/api/subkeys', createSubkeyRouter({ db, requireAuth, oneapi, credentials, subkeys }));
// 安全：归属只认 credentials.user_id，用户无法用他人 credentialId 创建/操作子 Key。

const express = require('express');

const MAX_SUBKEYS = 10; // 防止单卡无限开子 Key

module.exports = function createSubkeyRouter({ db, requireAuth, oneapi, credentials, subkeys }) {
  const router = express.Router();

  // 找到当前用户拥有的、已发放的主凭据；否则返回 null
  function ownedCredential(req, credentialId) {
    const id = Number(credentialId);
    if (!id || !Number.isInteger(id)) return null;
    const rows = credentials.listForUser(req.user.id, undefined, 200);
    return rows.find((c) => c.id === id && c.status === 'issued' && c.token_id) || null;
  }

  // 列出某主凭据下的子 Key
  router.get('/:credentialId', requireAuth, (req, res) => {
    const parent = ownedCredential(req, req.params.credentialId);
    if (!parent) return res.status(404).json({ error: '主令牌不存在或无权限' });
    res.json({
      success: true,
      data: {
        items: subkeys.listForParent(req.user.id, parent.id),
        budget: subkeys.quotaBudget(parent.id, parent.remain_quota),
        max: MAX_SUBKEYS,
      },
    });
  });

  // 创建子 Key：额度上限/模型白名单/过期时间
  router.post('/:credentialId', requireAuth, async (req, res) => {
    const parent = ownedCredential(req, req.params.credentialId);
    if (!parent) return res.status(404).json({ error: '主令牌不存在或无权限' });
    if (!oneapi.isConfigured()) {
      return res.status(503).json({ error: 'One API 未配置，无法创建子 Key' });
    }
    if (subkeys.countActive(parent.id) >= MAX_SUBKEYS) {
      return res.status(409).json({ error: `单个主令牌最多 ${MAX_SUBKEYS} 个子 Key` });
    }

    const { name, quotaLimit, models, expiredTime } = req.body || {};
    const limit = Math.max(0, Math.floor(Number(quotaLimit)));
    if (!Number.isFinite(limit) || limit <= 0) {
      return res.status(400).json({ error: '额度上限必须为正整数' });
    }
    const budget = subkeys.quotaBudget(parent.id, parent.remain_quota);
    if (limit > budget.remaining) {
      return res.status(409).json({
        error: `额度不足：主令牌可分配 ${budget.remaining}，已分配 ${budget.used}`,
      });
    }

    try {
      const issued = await oneapi.createToken({
        name: `sub:${parent.token_id}:${String(name || 'key').slice(0, 20)}`,
        remainQuota: limit,
        expiredTime: Number(expiredTime) || -1,
        models: models ? String(models) : undefined,
      });
      const row = subkeys.create({
        ownerUserId: req.user.id,
        parentCredentialId: parent.id,
        parentTokenId: parent.token_id,
        name,
        keySuffix: String(issued.key || '').slice(-8),
        tokenId: issued.tokenId,
        quotaLimit: limit,
        models: models ? String(models) : null,
        expiredTime: Number(expiredTime) || -1,
      });
      // 不回传完整 key（安全）：只回尾号，完整 key 已在 One API 侧，用户可从上游控制台查看。
      res.json({ success: true, data: { ...row, keyTail: String(issued.key || '').slice(-4) } });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  // 启停子 Key
  router.post('/:credentialId/:subId/status', requireAuth, async (req, res) => {
    const parent = ownedCredential(req, req.params.credentialId);
    if (!parent) return res.status(404).json({ error: '主令牌不存在或无权限' });
    const row = subkeys.getById(Number(req.params.subId));
    if (!row || row.owner_user_id !== req.user.id || row.parent_credential_id !== parent.id) {
      return res.status(404).json({ error: '子 Key 不存在或无权限' });
    }
    const enable = req.body?.enabled === true;
    if (!row.token_id) return res.status(409).json({ error: '子 Key 缺少上游令牌 id' });
    try {
      await oneapi.setTokenStatus({ id: row.token_id, status: enable ? 1 : 2 });
      const updated = subkeys.setStatus(row.id, enable ? 'active' : 'disabled');
      res.json({ success: true, data: updated });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  // 删除子 Key（同时回收额度预算）
  router.delete('/:credentialId/:subId', requireAuth, async (req, res) => {
    const parent = ownedCredential(req, req.params.credentialId);
    if (!parent) return res.status(404).json({ error: '主令牌不存在或无权限' });
    const row = subkeys.getById(Number(req.params.subId));
    if (!row || row.owner_user_id !== req.user.id || row.parent_credential_id !== parent.id) {
      return res.status(404).json({ error: '子 Key 不存在或无权限' });
    }
    try {
      if (row.token_id) await oneapi.deleteToken({ id: row.token_id });
      subkeys.remove(row.id);
      res.json({ success: true, data: { id: row.id, deleted: true } });
    } catch (error) {
      res.status(502).json({ error: error.message });
    }
  });

  return router;
};

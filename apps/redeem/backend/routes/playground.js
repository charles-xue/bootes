'use strict';

// API Playground 路由：用户用自己已发放的令牌即时试调用。
// 挂载：app.use('/api/playground', createPlaygroundRouter({ requireAuth, playground }));

const express = require('express');

module.exports = function createPlaygroundRouter({ requireAuth, playground }) {
  const router = express.Router();

  // 能力状态 + 可试调用的令牌（只回元数据，绝不回明文 key）
  router.get('/status', requireAuth, (req, res) => {
    res.json({
      success: true,
      data: {
        configured: playground.isConfigured(),
        tokens: playground.listPlayableTokens(req.user.id),
      },
    });
  });

  // 试调用：从 body 传 tokenId + messages，key 由服务端按归属取，不回传
  router.post('/chat', requireAuth, async (req, res) => {
    const { tokenId, input } = req.body || {};
    if (!tokenId) return res.status(400).json({ error: '缺少 tokenId' });
    const result = await playground.run({ userId: req.user.id, tokenId, input: input || req.body });
    if (!result.ok) {
      const payload = { error: result.error };
      if (result.upstream) payload.upstream = result.upstream;
      return res.status(result.status || 502).json(payload);
    }
    res.json({
      success: true,
      data: {
        stream: result.stream,
        contentType: result.contentType,
        text: result.text,
        tokenId: result.tokenId,
        maskedKey: result.maskedKey,
      },
    });
  });

  return router;
};

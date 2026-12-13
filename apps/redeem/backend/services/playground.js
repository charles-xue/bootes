'use strict';

// API Playground 服务：让用户用「自己已发放的令牌」即时试调用，降低 support、提升转化。
// 安全边界：
//   1. 明文 key 只从 credentials 库按 (tokenId, userId) 读取，前端永不回传 key；
//   2. 只归属当前登录用户，越权返回 403/404，不带任何 key 出网到浏览器；
//   3. 未配置 ONEAPI_BASE_URL 或注入的 callModel 未就绪时明确返回能力状态，不假装成功。

function defaultCallModel({ baseUrl, apiKey, model, messages, stream, temperature, maxTokens, fetchImpl }) {
  if (!baseUrl) throw new Error('ONEAPI_BASE_URL 未配置，无法试调用');
  const url = `${String(baseUrl).replace(/\/+$/, '')}/v1/chat/completions`;
  const body = { model, messages, stream: Boolean(stream) };
  if (temperature !== undefined) body.temperature = temperature;
  if (maxTokens !== undefined) body.max_tokens = maxTokens;
  return (fetchImpl || fetch)(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
}

function createPlayground({ credentials, config = {}, callModel = defaultCallModel, fetchImpl } = {}) {
  const settings = {
    baseUrl: config.baseUrl || process.env.ONEAPI_BASE_URL || '',
    maxMessages: 20,
    maxChars: 8000,
  };

  // 列出当前用户可用于试调用的令牌（只回元数据，不回 key）
  function listPlayableTokens(userId) {
    const creds = credentials.listForUser(userId, 200) || [];
    return creds
      .filter((c) => c.status !== 'failed' && c.apiKey)
      .map((c) => ({
        tokenId: c.token_id || c.tokenId || null,
        orderId: c.order_id || c.orderId || null,
        name: c.token_name || c.tokenName || `令牌 #${c.token_id || c.id}`,
        provider: c.provider || 'one-api',
        maskedKey: maskKey(c.apiKey),
        issuedAt: c.created_at || c.createdAt || null,
      }));
  }

  function maskKey(key) {
    const s = String(key || '');
    if (s.length <= 10) return 'sk-****';
    return `${s.slice(0, 6)}****${s.slice(-4)}`;
  }

  // 校验输入，返回规范化 messages 或抛错
  function normalizeInput(input = {}) {
    const messages = Array.isArray(input.messages) ? input.messages : [];
    if (!messages.length) throw new Error('messages 不能为空');
    if (messages.length > settings.maxMessages) throw new Error(`messages 最多 ${settings.maxMessages} 条`);
    const normalized = messages.map((m) => {
      const role = String(m.role || 'user');
      if (!['system', 'user', 'assistant'].includes(role)) throw new Error(`非法 role: ${role}`);
      const content = String(m.content ?? '');
      if (!content.trim()) throw new Error('message content 不能为空');
      if (content.length > settings.maxChars) throw new Error(`单条消息不能超过 ${settings.maxChars} 字`);
      return { role, content };
    });
    const model = String(input.model || '').trim();
    if (!model) throw new Error('model 不能为空');
    if (model.length > 128) throw new Error('model 名称过长');
    return {
      model,
      messages: normalized,
      stream: Boolean(input.stream),
      temperature: input.temperature === undefined ? undefined : Number(input.temperature),
      maxTokens: input.maxTokens === undefined ? undefined : Number(input.maxTokens),
    };
  }

  async function run({ userId, tokenId, input }) {
    const params = normalizeInput(input);
    const cred = credentials.findByTokenForUser
      ? credentials.findByTokenForUser(tokenId, userId)
      : (credentials.listForUser(userId, 200) || []).find(
          (c) => String(c.token_id || c.tokenId) === String(tokenId)
        );
    if (!cred || !cred.apiKey) {
      return { ok: false, status: 404, error: '令牌不存在或不属于当前用户' };
    }
    if (cred.status === 'failed') {
      return { ok: false, status: 403, error: '该令牌不可用' };
    }

    let upstream;
    try {
      upstream = await callModel({
        baseUrl: settings.baseUrl,
        apiKey: cred.apiKey,
        model: params.model,
        messages: params.messages,
        stream: params.stream,
        temperature: params.temperature,
        maxTokens: params.maxTokens,
        fetchImpl,
      });
    } catch (err) {
      return { ok: false, status: 502, error: `试调用失败: ${err.message}` };
    }

    const contentType = String(upstream.headers?.get?.('content-type') || '');
    const text = await upstream.text();
    if (!upstream.ok) {
      return { ok: false, status: 502, error: `上游返回 ${upstream.status}`, upstream: text.slice(0, 800) };
    }
    return {
      ok: true,
      status: 200,
      stream: params.stream || contentType.includes('text/event-stream'),
      contentType: contentType || 'application/json',
      text,
      tokenId,
      maskedKey: maskKey(cred.apiKey),
    };
  }

  return {
    listPlayableTokens,
    normalizeInput,
    run,
    isConfigured: () => Boolean(settings.baseUrl),
    settings,
  };
}

module.exports = { createPlayground, defaultCallModel };

'use strict';

// 轻量内存限流：按 IP + 路由维度做固定窗口计数，避免卡密接口被暴力枚举。
// 单实例部署足够；多实例场景应换成 Redis 等共享存储。

const buckets = new Map();

function rateLimit({ windowMs = 60_000, max = 30, key = 'default', message = '请求过于频繁，请稍后再试' } = {}) {
  return function limiter(req, res, next) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const bucketKey = `${key}:${ip}`;
    const now = Date.now();
    let entry = buckets.get(bucketKey);
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 };
      buckets.set(bucketKey, entry);
    }
    entry.count += 1;
    if (entry.count > max) {
      res.setHeader('Retry-After', Math.ceil((entry.start + windowMs - now) / 1000));
      return res.status(429).json({ error: message });
    }
    next();
  };
}

// 定时清理过期桶，避免长期运行内存缓慢增长
const timer = setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) {
    if (now - v.start >= 120_000) buckets.delete(k);
  }
}, 60_000);
timer.unref?.();

module.exports = { rateLimit };

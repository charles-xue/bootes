'use strict';

// 运营工具箱（纯函数，零依赖、零 I/O）：8 项能力的确定性计算逻辑。
// 不碰 db.js / commerce-db.js 等并行会话正在编辑的模块；全部可在 node:test 下单测。

// ---------- 17. 多上游智能路由 ----------

/** 按延迟/成功率/价格综合打分选上游渠道。分数越高越优先。 */
function scoreChannel(ch, weights) {
  const w = Object.assign({ latency: 0.4, success: 0.4, price: 0.2 }, weights || {});
  const cap = Math.max(1, ch.capacity || 1);
  const lat = Math.max(0, 1 - (ch.latencyMs || 0) / cap);
  const succ = Math.max(0, Math.min(1, ch.successRate == null ? 1 : ch.successRate));
  const price = Math.max(0, 1 - (ch.price || 0) / Math.max(0.0001, cap));
  return Number((lat * w.latency + succ * w.success + price * w.price).toFixed(4));
}

function selectUpstream(channels, failedIds, weights) {
  const failed = new Set(failedIds || []);
  const ranked = (channels || [])
    .filter((c) => c && !c.disabled && !failed.has(c.id))
    .map((c) => ({ id: c.id, name: c.name || c.id, score: scoreChannel(c, weights), latencyMs: c.latencyMs || 0 }))
    .sort((a, b) => b.score - a.score);
  return {
    selected: ranked[0] || null,
    ranked,
    fallback: ranked.slice(1, 3).map((r) => r.id),
    allFailed: ranked.length === 0,
  };
}

// ---------- 18. 分销返佣码 ----------

function makeAffiliateCode(userId, salt) {
  const base = `${userId}:${salt || ''}`;
  let h = 0;
  for (let i = 0; i < base.length; i++) h = ((h << 5) - h + base.charCodeAt(i)) | 0;
  const tag = Math.abs(h).toString(36).toUpperCase().slice(0, 5).padStart(5, '0');
  return `AFF-${tag}`;
}

/** 按等级计算返佣：普通 5% / 银 8% / 金 12%。 */
function commission(amount, tier) {
  const rate = { normal: 0.05, silver: 0.08, gold: 0.12 }[tier] || 0.05;
  return { rate, amount: Number((Math.max(0, amount) * rate).toFixed(2)) };
}

// ---------- 19. 实时限流冻结 ----------

/** 滑动窗口计数：超过限额则冻结，返回是否放行。 */
function rateLimit(state, nowMs, limit, windowMs) {
  const cutoff = nowMs - windowMs;
  const hits = (state.hits || []).filter((t) => t > cutoff);
  hits.push(nowMs);
  const allowed = hits.length <= limit;
  return {
    allowed,
    frozen: !allowed,
    count: hits.length,
    limit,
    resetAtMs: hits.length ? hits[0] + windowMs : nowMs + windowMs,
    state: { hits },
  };
}

// ---------- 20. 毛利看板 ----------

/** 按 key 聚合收入与成本，算毛利与毛利率。 */
function marginDashboard(rows) {
  const by = new Map();
  for (const r of rows || []) {
    const key = r.key || 'unknown';
    const agg = by.get(key) || { key, revenue: 0, cost: 0, count: 0 };
    agg.revenue += Number(r.revenue || 0);
    agg.cost += Number(r.cost || 0);
    agg.count += 1;
    by.set(key, agg);
  }
  const items = [...by.values()].map((a) => {
    const profit = Number((a.revenue - a.cost).toFixed(2));
    return {
      key: a.key,
      revenue: Number(a.revenue.toFixed(2)),
      cost: Number(a.cost.toFixed(2)),
      profit,
      marginPct: a.revenue > 0 ? Number((profit / a.revenue * 100).toFixed(2)) : 0,
      count: a.count,
    };
  });
  items.sort((x, y) => y.profit - x.profit);
  const totalRevenue = items.reduce((s, x) => s + x.revenue, 0);
  const totalCost = items.reduce((s, x) => s + x.cost, 0);
  return {
    items,
    totalRevenue: Number(totalRevenue.toFixed(2)),
    totalCost: Number(totalCost.toFixed(2)),
    totalProfit: Number((totalRevenue - totalCost).toFixed(2)),
  };
}

// ---------- 37. 开发者门户 ----------

const API_ENDPOINTS = [
  { method: 'POST', path: '/v1/chat/completions', desc: '模型调用（OpenAI 兼容）' },
  { method: 'GET', path: '/api/account/usage', desc: '查询用量与余额' },
  { method: 'POST', path: '/api/redeem', desc: '卡密兑换' },
];

function developerPortal(apiBase, token) {
  return {
    endpoints: API_ENDPOINTS,
    curlExample: `curl ${apiBase || 'http://localhost:3000'}/v1/chat/completions \\\n  -H "Authorization: Bearer ${token || '<YOUR_TOKEN>'}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"你好"}]}'`,
    note: '密钥请勿提交到代码库；使用环境变量注入。',
  };
}

// ---------- 38. 发票管理 ----------

function invoiceStateMachine(current, action) {
  const allowed = {
    pending: ['approved', 'rejected'],
    approved: ['issued'],
    issued: [],
    rejected: [],
  };
  const next = (allowed[current] || []).includes(action);
  return { ok: next, from: current, to: next ? action : current, reason: next ? '' : `非法状态迁移: ${current} -> ${action}` };
}

function invoicesCsv(invoices) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = ['id', 'userId', 'amount', 'title', 'status'];
  return [head.join(','), ...(invoices || []).map((i) =>
    [i.id, i.userId, i.amount, i.title, i.status].map(esc).join(','))].join('\r\n');
}

// ---------- 39. 订阅套餐 ----------

const PLANS = [
  { id: 'basic', name: '基础版', monthly: 29, quota: 100, days: 30 },
  { id: 'pro', name: '专业版', monthly: 99, quota: 500, days: 30 },
  { id: 'yearly', name: '年度版', monthly: 899, quota: 6000, days: 365 },
];

function subscriptionStatus(planId, startDate, nowMs) {
  const plan = PLANS.find((p) => p.id === planId);
  if (!plan) return { error: '未知套餐' };
  const start = new Date(startDate).getTime();
  const end = start + plan.days * 86400000;
  const remaining = Math.max(0, end - (nowMs || Date.now()));
  return {
    plan: plan.id,
    end: new Date(end).toISOString(),
    remainingDays: Math.ceil(remaining / 86400000),
    expired: remaining <= 0,
    renewSoon: remaining > 0 && remaining <= 7 * 86400000,
  };
}

// ---------- 40. 审计日志 ----------

function auditEntry(actor, action, target, detail) {
  return {
    id: `AUD-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    ts: new Date().toISOString(),
    actor: String(actor || 'system'),
    action: String(action || ''),
    target: String(target || ''),
    detail: detail || {},
  };
}

function filterAudit(entries, actor, action) {
  return (entries || []).filter((e) =>
    (!actor || e.actor === actor) && (!action || e.action === action));
}

module.exports = {
  scoreChannel, selectUpstream,
  makeAffiliateCode, commission,
  rateLimit,
  marginDashboard,
  developerPortal, API_ENDPOINTS,
  invoiceStateMachine, invoicesCsv,
  PLANS, subscriptionStatus,
  auditEntry, filterAudit,
};

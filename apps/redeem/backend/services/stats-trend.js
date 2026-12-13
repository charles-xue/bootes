'use strict';

// 多维运营统计趋势（借鉴 one-hub 的管理员分析统计界面 / 月度账单思路）。
// 纯函数、零 I/O：只吃调用方传入的订单数组，不改 db.js / admin.js 等并行会话文件。
// 维度：按日聚合、按产品、按用户，附环比趋势和成功率；可读性好、可单测。

const SUCCESS = new Set(['success', 'paid', 'done', 'completed', 'delivered', '已兑换', '成功']);

function isSuccess(o) {
  return SUCCESS.has(String(o && (o.status || o.state) || '').toLowerCase()) ||
    o && (o.success === true || o.ok === true);
}

function dayKey(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  // 本地日（与运营后台一致），YYYY-MM-DD。
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function amountOf(o) {
  const v = Number(o && (o.amount ?? o.price ?? o.total ?? 0));
  return Number.isFinite(v) ? v : 0;
}

function pct(n, d) {
  return d > 0 ? Math.round((n / d) * 10000) / 100 : 0;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * 按日聚合：返回按日期升序的 [{date, orders, success, failed, amount, successRate}]。
 */
function dailySeries(orders) {
  const byDay = new Map();
  for (const o of orders || []) {
    const key = dayKey(o && (o.created_at || o.createdAt || o.date));
    if (!key) continue;
    let row = byDay.get(key);
    if (!row) {
      row = { date: key, orders: 0, success: 0, failed: 0, amount: 0 };
      byDay.set(key, row);
    }
    row.orders += 1;
    if (isSuccess(o)) row.success += 1;
    else row.failed += 1;
    row.amount += amountOf(o);
  }
  return [...byDay.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((r) => ({ ...r, amount: round2(r.amount), successRate: pct(r.success, r.orders) }));
}

/**
 * 环比：给按日序列每行附 prevOrders / changePct（相对上一日订单数）。
 */
function withDayOverDay(series) {
  return series.map((r, i) => {
    const prev = i > 0 ? series[i - 1].orders : 0;
    const changePct = i > 0 ? (prev > 0 ? round2(((r.orders - prev) / prev) * 100) : 100) : 0;
    return { ...r, prevOrders: prev, changePct };
  });
}

/**
 * 按维度聚合（product / user / channel）: 降序 top N。
 */
function breakdown(orders, field, limit = 10) {
  const byKey = new Map();
  const pick = (o) => {
    if (!o) return '';
    if (field === 'product') return o.product_name || o.productName || o.target_plan || o.plan || '(未标注)';
    if (field === 'user') return o.user_id != null ? String(o.user_id) : (o.account_email || '(匿名)');
    if (field === 'channel') return o.channel || o.channelName || '(未标注)';
    return String(o[field] ?? '(未标注)');
  };
  for (const o of orders || []) {
    const key = String(pick(o));
    let row = byKey.get(key);
    if (!row) {
      row = { key, orders: 0, success: 0, failed: 0, amount: 0 };
      byKey.set(key, row);
    }
    row.orders += 1;
    if (isSuccess(o)) row.success += 1;
    else row.failed += 1;
    row.amount += amountOf(o);
  }
  return [...byKey.values()]
    .sort((a, b) => b.orders - a.orders || a.key.localeCompare(b.key))
    .slice(0, Math.max(1, Math.min(limit, 100)))
    .map((r) => ({ ...r, amount: round2(r.amount), successRate: pct(r.success, r.orders) }));
}

/**
 * 总览：趋势分析入口。返回 daily / products / users / channels / overall。
 */
function analyzeTrend(orders, opts = {}) {
  const list = Array.isArray(orders) ? orders : [];
  const daily = withDayOverDay(dailySeries(list));
  const total = list.length;
  const success = list.filter(isSuccess).length;
  const amount = round2(list.reduce((s, o) => s + amountOf(o), 0));

  const trend = daily.length >= 2
    ? (daily[daily.length - 1].orders >= daily[daily.length - 2].orders ? 'up' : 'down')
    : 'flat';
  const overall = {
    totalOrders: total,
    successOrders: success,
    failedOrders: total - success,
    successRate: pct(success, total),
    totalAmount: amount,
    days: daily.length,
    trend,
  };
  return {
    overall,
    daily,
    products: breakdown(list, 'product', opts.limit || 10),
    users: breakdown(list, 'user', opts.limit || 10),
    channels: breakdown(list, 'channel', opts.limit || 10),
  };
}

module.exports = {
  isSuccess,
  dayKey,
  dailySeries,
  withDayOverDay,
  breakdown,
  analyzeTrend,
};

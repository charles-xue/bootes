'use strict';

// 财务对账导出：把订单与统计聚合为可下载的 CSV。
// 只读主 db（由调用方注入），不修改任何并行会话正在编辑的文件。

// 兼容两种注入形态：测试中的裸 SQLite handle（有 prepare）与真实 db 模块（handle 在 .db 上）。
function handle(db) {
  return db && typeof db.prepare === 'function' ? db : db.db;
}

function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(headers, rows) {
  return [headers.join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n');
}

/** Daily sales/recharge summary from the statistics table. */
function dailySummary(db, days = 30) {
  db = handle(db);
  const rows = db.prepare(`
    SELECT date, total_orders, success_orders, failed_orders, total_amount
    FROM statistics ORDER BY date DESC LIMIT ?
  `).all(Math.max(1, Math.min(days, 365)));
  return rows;
}

/** Per-order ledger with code cost vs. delivered plan for reconciliation. */
function orderLedger(db, limit = 500, status = null) {
  db = handle(db);
  const params = [];
  let where = '';
  if (status) { where = 'WHERE o.status = ?'; params.push(status); }
  params.push(Math.max(1, Math.min(limit, 5000)));
  return db.prepare(`
    SELECT o.order_id, o.created_at, o.status, o.channel, o.target_plan,
      o.account_email, rc.product_name, rc.price AS code_price,
      rc.cost AS code_cost, o.user_id
    FROM orders o LEFT JOIN redeem_codes rc ON rc.id = o.code_id
    ${where} ORDER BY o.created_at DESC LIMIT ?
  `).all(...params);
}

/** Build a UTF-8 BOM CSV (Excel-friendly on Windows) for daily summary. */
function exportDailyCsv(db, days = 30) {
  const rows = dailySummary(db, days);
  const headers = ['日期', '订单数', '成功', '失败', '成功率', '金额'];
  const body = rows.map((r) => [
    r.date, r.total_orders, r.success_orders, r.failed_orders,
    r.total_orders ? `${((r.success_orders / r.total_orders) * 100).toFixed(1)}%` : '0%',
    r.total_amount || 0,
  ]);
  return '\uFEFF' + toCsv(headers, body);
}

/** Build a per-order reconciliation CSV with a gross-margin column. */
function exportOrdersCsv(db, limit = 500, status = null) {
  const rows = orderLedger(db, limit, status);
  const headers = [
    '订单号', '时间', '状态', '通道', '套餐', '产品', '卡密售价', '卡密成本', '毛利', '用户ID', '账户',
  ];
  const body = rows.map((r) => {
    const price = Number(r.code_price) || 0;
    const cost = Number(r.code_cost) || 0;
    return [
      r.order_id, r.created_at, r.status, r.channel, r.target_plan,
      r.product_name || '', price, cost, (price - cost).toFixed(2), r.user_id || '', r.account_email || '',
    ];
  });
  return '\uFEFF' + toCsv(headers, body);
}

/** Aggregate gross margin totals for an admin dashboard. */
function summary(db) {
  db = handle(db);
  const row = db.prepare(`
    SELECT COUNT(*) AS orders,
      SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
      SUM(CASE WHEN status='refunded' THEN 1 ELSE 0 END) AS refunded
    FROM orders
  `).get();
  const prod = db.prepare(`
    SELECT COUNT(*) AS n,
      COALESCE(SUM(rc.price), 0) AS revenue,
      COALESCE(SUM(rc.cost), 0) AS cost
    FROM orders o LEFT JOIN redeem_codes rc ON rc.id = o.code_id
    WHERE o.status='completed'
  `).get();
  return {
    ...row,
    revenue: Number(prod.revenue) || 0,
    cost: Number(prod.cost) || 0,
    gross_margin: (Number(prod.revenue) || 0) - (Number(prod.cost) || 0),
  };
}

module.exports = {
  csvCell, toCsv, dailySummary, orderLedger, exportDailyCsv, exportOrdersCsv, summary,
};

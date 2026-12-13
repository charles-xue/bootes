'use strict';

// 卡密库存管理：按状态/商品筛选、分页、汇总与 CSV 导出（竞品 sub2api-relay 的核心运营能力）。
// 工厂注入主 db 与鉴权，直接查询 redeem_codes，不改共享 db.js（并行会话在用）。

const express = require('express');

const MAX_LIMIT = 500;

function clamp(value, fallback, min, max) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(n, max)) : fallback;
}

function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildWhere(query) {
  const clauses = [];
  const params = [];
  if (query.status) {
    clauses.push('status = ?');
    params.push(String(query.status));
  }
  if (query.type) {
    clauses.push('type = ?');
    params.push(String(query.type));
  }
  if (query.product) {
    clauses.push('product_name LIKE ?');
    params.push(`%${String(query.product)}%`);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

module.exports = function createInventoryRouter({ db, requireAuth, requireAdmin }) {
  const router = express.Router();
  router.use(requireAuth, requireAdmin);

  // 库存汇总：各状态数量 + 按商品分组，供运营看板
  router.get('/summary', (req, res) => {
    try {
      const byStatus = db.db.prepare(`
        SELECT status, COUNT(*) AS n FROM redeem_codes GROUP BY status ORDER BY n DESC
      `).all();
      const byProduct = db.db.prepare(`
        SELECT product_name, type, COUNT(*) AS total,
          SUM(CASE WHEN status = 'unused' THEN 1 ELSE 0 END) AS unused,
          SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END) AS used
        FROM redeem_codes GROUP BY product_name, type ORDER BY total DESC
      `).all();
      res.json({ success: true, data: { byStatus, byProduct } });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // 分页列表
  router.get('/codes', (req, res) => {
    try {
      const page = clamp(req.query.page, 1, 1, 100000);
      const limit = clamp(req.query.limit, 50, 1, MAX_LIMIT);
      const offset = (page - 1) * limit;
      const { where, params } = buildWhere(req.query);

      const total = db.db.prepare(`SELECT COUNT(*) AS n FROM redeem_codes ${where}`).get(...params).n;
      const codes = db.db.prepare(`
        SELECT id, code, type, product_name, price, status, used_at, order_id, created_at
        FROM redeem_codes ${where}
        ORDER BY id DESC LIMIT ? OFFSET ?
      `).all(...params, limit, offset);

      // 只展示卡密本身；order_id 用于追溯，不泄露会话等敏感字段
      res.json({
        success: true,
        data: { codes, pagination: { page, limit, total, pages: Math.ceil(total / limit) } },
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  // CSV 导出（带 BOM，Excel 中文不乱码）
  router.get('/export.csv', (req, res) => {
    try {
      const { where, params } = buildWhere(req.query);
      const rows = db.db.prepare(`
        SELECT id, code, type, product_name, price, status, used_at, order_id, created_at
        FROM redeem_codes ${where} ORDER BY id DESC LIMIT ?
      `).all(...params, MAX_LIMIT);

      const headers = ['id', 'code', 'type', 'product_name', 'price', 'status', 'used_at', 'order_id', 'created_at'];
      const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => csvCell(r[h])).join(','))];
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="bootes-codes.csv"');
      res.send('\uFEFF' + lines.join('\r\n'));
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  return router;
};

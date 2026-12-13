'use strict';

const express = require('express');
const workspaces = require('../services/workspace-store');

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

module.exports = function createWorkspaceRouter({ requireAuth, requireAdmin }) {
  const router = express.Router();
  router.use(requireAuth, requireAdmin);

  router.get('/', (_req, res) => res.json(workspaces.getReport()));
  router.post('/', (req, res) => {
    try {
      const item = workspaces.createOrganization({ name: req.body?.name, ownerUserId: req.user.id });
      res.status(201).json(item);
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  router.get('/tokens/available', (_req, res) => res.json({ items: workspaces.availableTokens() }));
  router.post('/:orgId/projects', (req, res) => {
    try {
      const item = workspaces.createProject({ orgId: req.params.orgId, ...req.body });
      res.status(201).json(item);
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  router.post('/:orgId/members', (req, res) => {
    try {
      const item = workspaces.addMember({ orgId: req.params.orgId, ...req.body });
      res.status(201).json(item);
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  router.post('/projects/:projectId/tokens', (req, res) => {
    try {
      const item = workspaces.bindToken({ projectId: req.params.projectId, ...req.body });
      res.status(201).json(item);
    } catch (error) { res.status(400).json({ error: error.message }); }
  });
  router.get('/:orgId/report', (req, res) => {
    const report = workspaces.getReport(req.params.orgId);
    if (!report.items.length) return res.status(404).json({ error: '组织不存在' });
    res.json(report);
  });
  router.get('/:orgId/report.csv', (req, res) => {
    const report = workspaces.getReport(req.params.orgId);
    if (!report.items.length) return res.status(404).json({ error: '组织不存在' });
    const rows = [['组织', '项目代码', '项目名称', '周期', '预算(元)', '成本(元)', '预算利用率(%)', '请求数', '已用配额', '剩余配额', '状态']];
    for (const org of report.items) {
      for (const p of org.projects) {
        rows.push([org.name, p.code, p.name, p.period, (p.budget_cents / 100).toFixed(2), (p.cost_cents / 100).toFixed(2), p.utilization_percent ?? '', p.requests, p.used_quota, p.remain_quota, p.budget_status]);
      }
    }
    const csv = '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="workspace-${req.params.orgId}-cost-report.csv"`);
    res.send(csv);
  });
  return router;
};

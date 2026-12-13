'use strict';

// 数据治理工具：备份恢复清单、渠道对账、用户数据导出与注销、配置版本回滚。
// 纯函数 + 零依赖，与并行会话的 ops-toolkit / commerce-db / backup 等实现互不干扰。

/** 57. 数据备份恢复：生成备份清单与恢复计划（纯描述，不实际读写磁盘）。 */
function backupManifest(tables, options = {}) {
  const at = options.at || new Date().toISOString();
  const include = Array.isArray(options.include) && options.include.length
    ? options.include
    : tables.map((t) => t.name);
  const selected = tables.filter((t) => include.includes(t.name));
  const totalRows = selected.reduce((s, t) => s + (t.rows || 0), 0);
  const snapshotId = `bak-${at.replace(/[-:.TZ]/g, '').slice(0, 14)}`;
  return {
    snapshotId,
    createdAt: at,
    database: options.database || 'redeem.sqlite',
    tables: selected.map((t) => ({ name: t.name, rows: t.rows || 0 })),
    totalRows,
    estimatedBytes: totalRows * (options.bytesPerRow || 256),
  };
}

function restorePlan(manifest, options = {}) {
  const strategy = options.strategy || 'merge'; // merge | replace
  if (!['merge', 'replace'].includes(strategy)) {
    throw new Error(`未知恢复策略: ${strategy}`);
  }
  if (!manifest || !Array.isArray(manifest.tables) || manifest.tables.length === 0) {
    throw new Error('备份清单为空，无法恢复');
  }
  return {
    snapshotId: manifest.snapshotId,
    strategy,
    steps: [
      { order: 1, action: 'verify', detail: '校验备份校验和与版本' },
      { order: 2, action: 'snapshot-current', detail: '恢复前对现有库做一次快照' },
      ...manifest.tables.map((t, i) => ({
        order: 3 + i,
        action: strategy === 'replace' ? 'replace-table' : 'upsert-table',
        detail: `${t.name} (${t.rows || 0} 行)`,
      })),
      { order: 3 + manifest.tables.length, action: 'reindex', detail: '重建索引' },
    ],
    tableCount: manifest.tables.length,
  };
}

/** 58. 渠道对账导出：按渠道聚合订单与成本，算毛利与差异。 */
function channelReconciliation(orders, channels = []) {
  const byChannel = new Map();
  for (const o of orders) {
    const key = o.channel || 'direct';
    if (!byChannel.has(key)) {
      byChannel.set(key, { channel: key, orders: 0, revenue: 0, cost: 0 });
    }
    const row = byChannel.get(key);
    row.orders += 1;
    row.revenue += Number(o.revenue || 0);
    row.cost += Number(o.cost || 0);
  }
  const channelNames = channels.length ? channels : [...byChannel.keys()];
  const rows = channelNames.map((name) => {
    const r = byChannel.get(name) || { channel: name, orders: 0, revenue: 0, cost: 0 };
    const profit = round(r.revenue - r.cost, 2);
    return {
      channel: name,
      orders: r.orders,
      revenue: round(r.revenue, 2),
      cost: round(r.cost, 2),
      profit,
      margin: r.revenue > 0 ? round((profit / r.revenue) * 100, 1) : 0,
    };
  }).sort((a, b) => b.revenue - a.revenue);
  return {
    rows,
    totalRevenue: round(rows.reduce((s, r) => s + r.revenue, 0), 2),
    totalProfit: round(rows.reduce((s, r) => s + r.profit, 0), 2),
    csv: toCsv(rows, ['channel', 'orders', 'revenue', 'cost', 'profit', 'margin']),
  };
}

/** 59. 用户数据导出与注销：整理用户数据为可导出包，并生成注销影响清单。 */
function exportUserData(userId, collections) {
  const sections = Object.entries(collections || {}).map(([name, rows]) => ({
    section: name,
    records: (rows || []).filter((r) => r.userId === userId || r.user_id === userId),
  }));
  return {
    userId,
    generatedAt: new Date().toISOString(),
    sections,
    recordCount: sections.reduce((s, x) => s + x.records.length, 0),
  };
}

function erasurePlan(userId, collections, options = {}) {
  const mode = options.mode || 'anonymize'; // anonymize | delete
  if (!['anonymize', 'delete'].includes(mode)) {
    throw new Error(`未知注销模式: ${mode}`);
  }
  const targets = Object.entries(collections || {}).map(([name, rows]) => ({
    collection: name,
    affected: (rows || []).filter((r) => r.userId === userId || r.user_id === userId).length,
    action: mode === 'delete' ? 'delete' : 'anonymize',
  })).filter((t) => t.affected > 0);
  return {
    userId,
    mode,
    targets,
    totalAffected: targets.reduce((s, t) => s + t.affected, 0),
    retain: options.retain || ['finance.ledger'], // 财务/合规记录默认保留
    note: mode === 'anonymize'
      ? '个人信息脱敏，保留聚合与财务记录'
      : '删除关联记录（保留项除外）',
  };
}

/** 60. 配置版本回滚：快照 diff + 回滚计划。 */
function snapshotConfig(config, label = '') {
  return {
    id: `cfg-${Date.now().toString(36)}`,
    label,
    capturedAt: new Date().toISOString(),
    values: flattenConfig(config),
  };
}

function configDiff(from, to) {
  const a = flattenConfig(from);
  const b = flattenConfig(to);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const changes = [];
  for (const k of keys) {
    if (a[k] !== b[k]) {
      changes.push({ key: k, from: a[k] ?? null, to: b[k] ?? null });
    }
  }
  return { changes, count: changes.length };
}

function rollbackPlan(current, target) {
  // target 既可以是快照对象（含 id/values 元数据），也可以是纯配置对象。
  const targetConfig = target && target.values ? target.values : target;
  const diff = configDiff(current, targetConfig);
  return {
    targetId: target && target.id ? target.id : null,
    changes: diff.changes.map((c) => ({ ...c, direction: `${c.from} -> ${c.to}` })),
    changeCount: diff.count,
    steps: [
      { order: 1, action: 'snapshot-current', detail: '回滚前快照当前配置' },
      { order: 2, action: 'apply', detail: `恢复 ${diff.count} 个键` },
      { order: 3, action: 'verify', detail: '校验配置完整性' },
      { order: 4, action: 'reload', detail: '热重载生效' },
    ],
  };
}

function flattenConfig(obj, prefix = '') {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenConfig(v, key));
    } else {
      out[key] = v;
    }
  }
  return out;
}

function round(v, digits) {
  const p = 10 ** digits;
  return Math.round(v * p) / p;
}

function toCsv(rows, cols) {
  const lines = [cols.join(',')];
  for (const r of rows) {
    lines.push(cols.map((c) => String(r[c] ?? '')).join(','));
  }
  return lines.join('\n');
}

module.exports = {
  backupManifest,
  restorePlan,
  channelReconciliation,
  exportUserData,
  erasurePlan,
  snapshotConfig,
  configDiff,
  rollbackPlan,
  flattenConfig,
};

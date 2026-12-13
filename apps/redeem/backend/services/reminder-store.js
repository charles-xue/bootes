'use strict';

// 额度提醒：把 usage_ledger 的低额度/耗尽告警事件触达到用户，闭合「用量 → 提醒 → 复购」链路。
//
// 设计要点：
// - 独立 DB（REMINDER_DB_PATH），不碰并行会话正在改的 commerce-db / usage-ledger / notifier。
// - 一次性闩锁：按 usage_events.id 去重。usage-ledger 只在状态「进入」low/exhausted 时产生事件，
//   恢复后再进入会产生新 id —— 因此「通知一次 + 恢复后自动重置」天然成立，且不会重放旧事件。
// - 用户可配阈值/渠道/接收地址/开关；渠道实际投递交给 notifier（log/telegram/email webhook）。

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const dbPath = process.env.REMINDER_DB_PATH || path.join(__dirname, '../../../data/reminders.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS reminder_prefs (
    user_id INTEGER PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    threshold REAL NOT NULL DEFAULT 0.2,
    channel VARCHAR(20) NOT NULL DEFAULT 'log',
    recipient TEXT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec(`
  CREATE TABLE IF NOT EXISTS reminder_locks (
    src_event_id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL,
    token_id INTEGER,
    kind VARCHAR(30) NOT NULL,
    notified_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);
db.exec('CREATE INDEX IF NOT EXISTS idx_reminder_locks_user ON reminder_locks(user_id)');

const DEFAULT_THRESHOLD = Math.min(1, Math.max(0, Number(process.env.QUOTA_ALERT_THRESHOLD || 0.2)));
const CHANNELS = ['log', 'telegram', 'email'];
const ALERT_KINDS = new Set(['low_quota', 'exhausted']);

function _defaults(userId) {
  return { user_id: userId, enabled: 1, threshold: DEFAULT_THRESHOLD, channel: 'log', recipient: null };
}

function getPrefs(userId) {
  if (!userId) return _defaults(null);
  const row = db.prepare('SELECT * FROM reminder_prefs WHERE user_id = ?').get(userId);
  return row ? { ...row, enabled: Number(row.enabled) === 1 } : { ..._defaults(userId), enabled: true };
}

function setPrefs(userId, input = {}) {
  if (!userId) throw new Error('缺少用户标识');
  const current = getPrefs(userId);
  const enabled = input.enabled === undefined ? current.enabled : Boolean(input.enabled);
  const threshold = input.threshold === undefined
    ? current.threshold
    : Math.min(1, Math.max(0, Number(input.threshold)));
  const channel = input.channel === undefined ? current.channel : String(input.channel);
  if (!CHANNELS.includes(channel)) throw new Error(`不支持的提醒渠道: ${channel}`);
  const recipient = input.recipient === undefined ? current.recipient : (input.recipient ? String(input.recipient).slice(0, 200) : null);

  db.prepare(`
    INSERT INTO reminder_prefs (user_id, enabled, threshold, channel, recipient, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(user_id) DO UPDATE SET
      enabled = excluded.enabled, threshold = excluded.threshold,
      channel = excluded.channel, recipient = excluded.recipient,
      updated_at = datetime('now')
  `).run(userId, enabled ? 1 : 0, threshold, channel, recipient);
  return getPrefs(userId);
}

function isNotified(eventId) {
  return Boolean(db.prepare('SELECT 1 FROM reminder_locks WHERE src_event_id = ?').get(eventId));
}

function resolveOwner(usageLedger, tokenId, detail) {
  let owner = null;
  if (tokenId != null) {
    owner = usageLedger.db.prepare(`
      SELECT user_id, token_id, order_id FROM usage_ledger
      WHERE token_id = ? ORDER BY id DESC LIMIT 1
    `).get(tokenId) || null;
  }
  // token_id 缺失时从事件 detail 里的 order= 反查订单归属
  if ((!owner || !owner.user_id) && detail) {
    const m = String(detail).match(/order=([^\s]+)/);
    if (m && usageLedger.db.prepare) {
      try {
        owner = usageLedger.db.prepare(`
          SELECT user_id, token_id, order_id FROM usage_ledger
          WHERE order_id = ? ORDER BY id DESC LIMIT 1
        `).get(m[1]) || owner;
      } catch (_) { /* 老库无索引也能查，忽略异常 */ }
    }
  }
  return owner || null;
}

/**
 * 扫描告警事件并把未通知过的触达用户。
 * @param {object} deps { usageLedger, cdb, notifier }
 * @param {object} opts  { userId?: number, limit?: number }
 */
function processAlerts(deps, opts = {}) {
  const { usageLedger, cdb } = deps;
  if (!usageLedger || !cdb) throw new Error('processAlerts 需要 usageLedger 与 cdb 依赖');
  const limit = Math.max(1, Math.min(Number(opts.limit) || 100, 500));
  const alerts = usageLedger.listAlerts(limit);
  const result = { scanned: alerts.length, notified: 0, skipped: 0, reasons: {} };

  const bump = (reason) => { result.skipped += 1; result.reasons[reason] = (result.reasons[reason] || 0) + 1; };

  for (const alert of alerts) {
    if (!ALERT_KINDS.has(alert.kind)) { bump('kind'); continue; }
    if (isNotified(alert.id)) { bump('locked'); continue; }

    const owner = resolveOwner(usageLedger, alert.token_id, alert.detail);
    if (!owner || !owner.user_id) { bump('no_owner'); continue; }
    if (opts.userId && Number(owner.user_id) !== Number(opts.userId)) { bump('other_user'); continue; }

    const prefs = getPrefs(owner.user_id);
    if (!prefs.enabled) { bump('disabled'); continue; }

    const event = alert.kind === 'exhausted' ? 'quota_exhausted' : 'quota_low';
    const detail = alert.kind === 'exhausted'
      ? `令牌额度已耗尽，续费后立即恢复`
      : `令牌额度即将用尽，建议提前续费`;

    try {
      cdb.queueNotification({
        userId: owner.user_id,
        channel: prefs.channel,
        recipient: prefs.recipient,
        event,
        payload: {
          detail,
          order_id: owner.order_id || null,
          token_id: owner.token_id || null,
          action: 'renew',
          renew_path: '/account'
        }
      });
      db.prepare(`
        INSERT OR IGNORE INTO reminder_locks (src_event_id, user_id, token_id, kind)
        VALUES (?, ?, ?, ?)
      `).run(alert.id, owner.user_id, owner.token_id || null, alert.kind);
      result.notified += 1;
    } catch (error) {
      bump('enqueue_failed');
      console.error('[reminder] 通知入队失败:', error.message);
    }
  }
  return result;
}

function history(userId, limit = 50) {
  if (!userId) return [];
  return db.prepare(`
    SELECT src_event_id, token_id, kind, notified_at
    FROM reminder_locks WHERE user_id = ? ORDER BY notified_at DESC, src_event_id DESC LIMIT ?
  `).all(userId, Math.max(1, Math.min(limit, 200)));
}

function channelAvailability() {
  return {
    log: true,
    telegram: Boolean(process.env.TELEGRAM_BOT_TOKEN),
    email: Boolean(process.env.NOTIFY_EMAIL_WEBHOOK)
  };
}

function close() { db.close(); }

module.exports = {
  db, getPrefs, setPrefs, isNotified, processAlerts, history,
  channelAvailability, close, CHANNELS, DEFAULT_THRESHOLD, _dbPath: dbPath,
};

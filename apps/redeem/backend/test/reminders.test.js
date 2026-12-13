'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reminders-'));
process.env.REMINDER_DB_PATH = path.join(tmp, 'reminders.db');
process.env.QUOTA_ALERT_THRESHOLD = '0.2';

const reminders = require('../services/reminder-store');

// 模拟 usage-ledger：真实内存表结构，列表由测试控制
const alerts = [];
const owners = new Map(); // token_id -> { user_id, order_id }
const usageLedgerStub = {
  db: {
    prepare(sql) {
      return {
        get(...args) {
          if (sql.includes('WHERE token_id = ?')) {
            const key = Number(args[0]);
            return owners.get(key) || null;
          }
          if (sql.includes('WHERE order_id = ?')) {
            for (const v of owners.values()) if (v.order_id === args[0]) return v;
            return null;
          }
          return null;
        }
      };
    }
  },
  listAlerts() { return alerts.slice(); }
};

const queued = [];
const cdbStub = {
  queueNotification(n) { queued.push(n); return { ok: true }; }
};
const notifierStub = { processNotifications: async () => [] };

function makeAlert(id, kind, tokenId, detail) {
  return { id, kind, token_id: tokenId, detail, created_at: '2026-01-01 00:00:00' };
}

test.after(() => {
  reminders.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('默认偏好：enabled、阈值、渠道均为安全默认', () => {
  const p = reminders.getPrefs(42);
  assert.equal(p.enabled, true);
  assert.equal(p.threshold, 0.2);
  assert.equal(p.channel, 'log');
});

test('偏好校验：非法渠道被拒绝，阈值被钳制到 [0,1]', () => {
  assert.throws(() => reminders.setPrefs(1, { channel: 'carrier-pigeon' }), /不支持的提醒渠道/);
  const p = reminders.setPrefs(1, { threshold: 5, channel: 'telegram', recipient: '@me', enabled: true });
  assert.equal(p.threshold, 1);
  assert.equal(p.channel, 'telegram');
  assert.equal(p.recipient, '@me');
  const p2 = reminders.setPrefs(1, { threshold: -3 });
  assert.equal(p2.threshold, 0);
});

test('低额度告警触达用户，且同一事件只通知一次（闩锁）', () => {
  owners.set(11, { user_id: 7, token_id: 11, order_id: 'ord-77' });
  alerts.length = 0; queued.length = 0;
  reminders.setPrefs(7, { channel: 'log', enabled: true });
  alerts.push(makeAlert(101, 'low_quota', 11, 'order=ord-77 ratio=0.150'));

  const r1 = reminders.processAlerts({ usageLedger: usageLedgerStub, cdb: cdbStub, notifier: notifierStub });
  assert.equal(r1.notified, 1);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].userId, 7);
  assert.equal(queued[0].event, 'quota_low');
  assert.equal(queued[0].payload.order_id, 'ord-77');
  assert.equal(queued[0].payload.action, 'renew');

  const r2 = reminders.processAlerts({ usageLedger: usageLedgerStub, cdb: cdbStub, notifier: notifierStub });
  assert.equal(r2.notified, 0);
  assert.equal(r2.reasons.locked, 1);
  assert.equal(queued.length, 1);
});

test('恢复后再次低额度产生新事件 id，可再次通知（自动 rearm）', () => {
  alerts.length = 0; queued.length = 0;
  alerts.push(makeAlert(102, 'exhausted', 11, 'order=ord-77 remain=0'));
  const r = reminders.processAlerts({ usageLedger: usageLedgerStub, cdb: cdbStub, notifier: notifierStub });
  assert.equal(r.notified, 1);
  assert.equal(queued[0].event, 'quota_exhausted');
});

test('关闭提醒的用户不触达', () => {
  owners.set(12, { user_id: 8, token_id: 12, order_id: 'ord-88' });
  reminders.setPrefs(8, { enabled: false });
  alerts.length = 0; queued.length = 0;
  alerts.push(makeAlert(103, 'low_quota', 12, 'order=ord-88 ratio=0.1'));
  const r = reminders.processAlerts({ usageLedger: usageLedgerStub, cdb: cdbStub, notifier: notifierStub });
  assert.equal(r.notified, 0);
  assert.equal(r.reasons.disabled, 1);
  assert.equal(queued.length, 0);
});

test('userId 过滤：管理员扫描时只触达指定用户', () => {
  owners.set(13, { user_id: 9, token_id: 13, order_id: 'ord-99' });
  alerts.length = 0; queued.length = 0;
  alerts.push(makeAlert(104, 'low_quota', 11, 'order=ord-77 ratio=0.1'));
  alerts.push(makeAlert(105, 'low_quota', 13, 'order=ord-99 ratio=0.1'));
  const r = reminders.processAlerts({ usageLedger: usageLedgerStub, cdb: cdbStub, notifier: notifierStub }, { userId: 9 });
  assert.equal(r.notified, 1);
  assert.equal(r.reasons.other_user, 1);
  assert.equal(queued[0].userId, 9);
});

test('历史记录按用户返回，且不含其他用户的锁', () => {
  const h7 = reminders.history(7);
  assert.ok(h7.length >= 2);
  assert.ok(h7.every((x) => x.kind === 'low_quota' || x.kind === 'exhausted'));
  assert.equal(reminders.history(999999).length, 0);
});

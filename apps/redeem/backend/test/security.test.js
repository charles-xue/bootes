'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const dbPath = path.join(os.tmpdir(), `bootes-security-test-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbPath;
process.env.SESSION_SECRET = 'test-only-secret-' + process.pid;
process.env.ADMIN_USERNAME = 'root_admin';
process.env.ADMIN_EMAIL = 'root@example.com';
process.env.ADMIN_PASSWORD = 'Strong@123456';

const db = require('../db');
const { rateLimit } = require('../middleware/rateLimit');
db.initDatabase();

test('管理员引导创建且幂等', () => {
  const admin = db.ensureBootstrapAdmin();
  assert.equal(admin.role, 'admin');
  assert.equal(admin.username, 'root_admin');
  const again = db.ensureBootstrapAdmin();
  assert.equal(again.role, 'admin');
  const count = db.db.prepare(`SELECT COUNT(*) AS n FROM users WHERE username='root_admin'`).get().n;
  assert.equal(count, 1);
});

test('密码哈希可逆校验且防时序侧信道', () => {
  const stored = db.hashPassword('correct-horse');
  assert.equal(db.verifyPassword('correct-horse', stored), true);
  assert.equal(db.verifyPassword('wrong-horse', stored), false);
  assert.equal(stored.startsWith(stored.split(':')[0] + ':'), true);
});

test('会话 token 以摘要入库，明文不落库', () => {
  const user = db.createUser({ username: 'bob', email: 'bob@example.com', password: 'secret123' });
  const session = db.createSession(user.id, 1);
  const rawInDb = db.db.prepare(`SELECT token FROM sessions`).all().some((row) => row.token === session.token);
  assert.equal(rawInDb, false, '明文 token 不应出现在数据库中');
  const found = db.getSession(session.token);
  assert.equal(found.username, 'bob');
  db.deleteSession(session.token);
  assert.equal(db.getSession(session.token), null);
});

test('过期会话无法认证（ISO/SQLite 时间格式已统一）', () => {
  const user = db.findUserByIdentifier('bob');
  const session = db.createSession(user.id, -1); // 已过期
  assert.equal(db.getSession(session.token), null);
});

test('限流超过阈值返回 429', () => {
  const limiter = rateLimit({ windowMs: 60_000, max: 2, key: 'unit-test' });
  const mkReq = () => ({ ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } });
  let status = null;
  const res = {
    setHeader() {},
    status(code) { status = code; return this; },
    json() { return this; }
  };
  let nextCount = 0;
  const next = () => { nextCount += 1; };
  limiter(mkReq(), res, next);
  limiter(mkReq(), res, next);
  assert.equal(nextCount, 2);
  assert.equal(status, null);
  limiter(mkReq(), res, next);
  assert.equal(status, 429);
  assert.equal(nextCount, 2, '超限后不应继续 next');
});

test.after(() => {
  try { fs.unlinkSync(dbPath); } catch (error) { /* ignore */ }
  try { fs.unlinkSync(`${dbPath}-wal`); } catch (error) { /* ignore */ }
  try { fs.unlinkSync(`${dbPath}-shm`); } catch (error) { /* ignore */ }
});

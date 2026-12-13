const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const dbPath = process.env.DB_PATH || path.join(__dirname, '../../data/redeem.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode = WAL');
db.exec('PRAGMA foreign_keys = ON');

// Session token 只以 HMAC 摘要入库：即使 db 文件泄露也拿不到可用的登录 token。
// 未配置或占位值 → 生成一个进程内临时密钥并告警，兼容本地开发/测试；生产必须显式配置。
const SESSION_SECRET = process.env.SESSION_SECRET;
const PLACEHOLDER_SECRETS = new Set([
  'change-this-secret-key', 'your-secret-key-change-in-production',
  'your-super-secret-key-change-this', 'your-secret-key-change-me'
]);
const effectiveSecret =
  SESSION_SECRET && !PLACEHOLDER_SECRETS.has(SESSION_SECRET)
    ? SESSION_SECRET
    : crypto.randomBytes(32).toString('hex');
if (!SESSION_SECRET || PLACEHOLDER_SECRETS.has(SESSION_SECRET)) {
  console.warn('[security] SESSION_SECRET 未配置或仍为占位值：本次使用随机临时密钥，重启后所有会话失效。生产环境请在 .env 中设置强随机值。');
}
function hashToken(token) {
  return crypto.createHmac('sha256', effectiveSecret).update(token).digest('hex');
}

// SQLite 时间统一为 UTC 的 YYYY-MM-DD HH:MM:SS，才能与 datetime('now') 正确比较。
// 原实现把 ISO 字符串（带 T 和 Z）与之比较，字符串比较会失真，导致会话过期判断错误。
function sqliteNow(date = new Date()) {
  return date.toISOString().replace('T', ' ').slice(0, 19);
}

// BEGIN IMMEDIATE 拿到写锁，确保「验证卡密 + 建单 + 核销」是一个不可分割的操作。
function withTransaction(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

// Initialize database tables
function initDatabase() {
  // 卡密表
  db.exec(`
    CREATE TABLE IF NOT EXISTS redeem_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code VARCHAR(32) UNIQUE NOT NULL,
      type VARCHAR(50) NOT NULL,
      product_name VARCHAR(100) NOT NULL,
      price DECIMAL(10, 2) NOT NULL,
      status VARCHAR(20) DEFAULT 'unused',
      used_at DATETIME,
      order_id VARCHAR(36),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 订单表
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id VARCHAR(36) UNIQUE NOT NULL,
      code_id INTEGER,
      user_session TEXT,
      account_email VARCHAR(100),
      current_plan VARCHAR(50),
      target_plan VARCHAR(50),
      status VARCHAR(20) DEFAULT 'pending',
      error_message TEXT,
      channel VARCHAR(50),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      completed_at DATETIME,
      FOREIGN KEY (code_id) REFERENCES redeem_codes(id)
    )
  `);

  // 充值通道表
  db.exec(`
    CREATE TABLE IF NOT EXISTS channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name VARCHAR(50) UNIQUE NOT NULL,
      type VARCHAR(50) NOT NULL,
      config TEXT,
      status VARCHAR(20) DEFAULT 'active',
      priority INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // 统计表
  db.exec(`
    CREATE TABLE IF NOT EXISTS statistics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date DATE UNIQUE NOT NULL,
      total_orders INTEGER DEFAULT 0,
      success_orders INTEGER DEFAULT 0,
      failed_orders INTEGER DEFAULT 0,
      total_amount DECIMAL(10, 2) DEFAULT 0
    )
  `);

  // 用户表
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username VARCHAR(50) UNIQUE NOT NULL,
      email VARCHAR(100) UNIQUE NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      role VARCHAR(20) DEFAULT 'user',
      status VARCHAR(20) DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_login_at DATETIME
    )
  `);

  // 会话表
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      token VARCHAR(64) PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);

  // 兼容旧库：增量补齐订单字段
  const migrations = [
    `ALTER TABLE orders ADD COLUMN user_id INTEGER`,
    `ALTER TABLE orders ADD COLUMN attempts INTEGER DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN refunded_at DATETIME`
  ];
  for (const sql of migrations) {
    try {
      db.exec(sql);
    } catch (e) {
      // 字段已存在，忽略
    }
  }

  console.log('数据库初始化完成');
}

// Verify redeem code (read-only; never use this alone to authorise a recharge)
function verifyCode(code) {
  const stmt = db.prepare(`
    SELECT * FROM redeem_codes
    WHERE code = ? AND status = 'unused'
  `);
  return stmt.get(code) || null;
}

// 原子领取卡密：只有把 status 从 unused 改成 used 成功的请求才拿到兑换权。
function claimCode(code, orderId) {
  const stmt = db.prepare(`
    UPDATE redeem_codes
    SET status = 'used', used_at = datetime('now'), order_id = ?
    WHERE code = ? AND status = 'unused'
  `);
  return stmt.run(orderId, code).changes === 1;
}

// 失败退卡：订单转 failed 与卡密恢复 unused 在同一事务里，不会出现「钱扣了卡没退」。
function refundCode(orderId, reason = '充值失败') {
  return withTransaction(() => {
    const order = getOrder(orderId);
    if (!order || order.status === 'completed') return false;
    db.prepare(`
      UPDATE redeem_codes
      SET status = 'unused', used_at = NULL, order_id = NULL
      WHERE id = ? AND order_id = ?
    `).run(order.code_id, orderId);
    db.prepare(`
      UPDATE orders
      SET status = 'refunded', error_message = ?, refunded_at = datetime('now'), updated_at = datetime('now')
      WHERE order_id = ?
    `).run(reason, orderId);
    return true;
  });
}

// 重试时重新领取已经退回的卡密，避免同一张卡被重复消费。
function claimForRetry(orderId) {
  return withTransaction(() => {
    const order = getOrder(orderId);
    if (!order || !order.code || !['failed', 'refunded'].includes(order.status)) return false;
    if (!claimCode(order.code, orderId)) return false;
    db.prepare(`
      UPDATE orders
      SET status = 'processing', refunded_at = NULL, error_message = NULL, updated_at = datetime('now')
      WHERE order_id = ? AND status IN ('failed', 'refunded')
    `).run(orderId);
    return true;
  });
}

function createOrder(orderData) {
  return withTransaction(() => {
    const orderId = crypto.randomUUID();
    const codeInfo = verifyCode(orderData.code);
    if (!codeInfo) {
      throw new Error('卡密无效或已被使用');
    }
    if (!claimCode(orderData.code, orderId)) {
      throw new Error('卡密已被其他请求使用，请重试');
    }
    const stmt = db.prepare(`
      INSERT INTO orders (order_id, code_id, user_id, user_session, account_email, target_plan, channel, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'processing')
    `);
    stmt.run(
      orderId,
      codeInfo.id,
      orderData.userId || null,
      orderData.session,
      orderData.email,
      codeInfo.product_name,
      orderData.channel || 'default'
    );
    return { orderId, productName: codeInfo.product_name };
  });
}

function getOrder(orderId) {
  const stmt = db.prepare(`
    SELECT o.*, rc.code, rc.price
    FROM orders o LEFT JOIN redeem_codes rc ON rc.id = o.code_id
    WHERE o.order_id = ?
  `);
  return stmt.get(orderId) || null;
}

const ALLOWED_TRANSITIONS = {
  processing: ['processing', 'completed', 'failed'],
  failed: ['failed', 'completed'],
  refunded: ['refunded', 'completed']
};

function updateOrderStatus(orderId, status, errorMessage = null) {
  const order = getOrder(orderId);
  if (!order) throw new Error('订单不存在');
  if (status !== order.status && !(ALLOWED_TRANSITIONS[order.status] || []).includes(status)) {
    throw new Error(`非法状态流转: ${order.status} -> ${status}`);
  }
  const extra = status === 'completed' ? ", completed_at = datetime('now')" : '';
  const stmt = db.prepare(`
    UPDATE orders
    SET status = ?, error_message = ?, attempts = attempts + 1, updated_at = datetime('now')${extra}
    WHERE order_id = ?
  `);
  return stmt.run(status, errorMessage, orderId);
}

// Get all orders (admin)
function getOrders(limit = 100, offset = 0) {
  const stmt = db.prepare(`
    SELECT o.*, rc.code, rc.product_name as product_name
    FROM orders o
    LEFT JOIN redeem_codes rc ON rc.id = o.code_id
    ORDER BY o.created_at DESC
    LIMIT ? OFFSET ?
  `);
  return stmt.all(limit, offset);
}

// Get statistics
function getStats() {
  const stmt = db.prepare(`
    SELECT 
      COUNT(*) as total_orders,
      SUM(CASE WHEN o.status = 'completed' THEN 1 ELSE 0 END) as success_orders,
      SUM(CASE WHEN o.status = 'failed' THEN 1 ELSE 0 END) as failed_orders,
      SUM(CASE WHEN o.status = 'completed' THEN rc.price ELSE 0 END) as total_amount
    FROM orders o
    LEFT JOIN redeem_codes rc ON rc.id = o.code_id
  `);
  return stmt.get();
}

// Generate batch codes
function generateCodes(count, type, productName, price) {
  const generated = [];
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const length = parseInt(process.env.REDEEM_CODE_LENGTH) || 16;

  const stmt = db.prepare(`
    INSERT INTO redeem_codes (code, type, product_name, price)
    VALUES (?, ?, ?, ?)
  `);

  for (let i = 0; i < count; i++) {
    let code = '';
    for (let j = 0; j < length; j++) {
      code += chars.charAt(crypto.randomInt(chars.length));
    }
    generated.push({ code, type, productName, price });
  }

  withTransaction(() => {
    for (const item of generated) {
      stmt.run(item.code, item.type, item.productName, item.price);
    }
  });

  return generated;
}

// Get available channels
function getChannels() {
  const stmt = db.prepare(`
    SELECT * FROM channels WHERE status = 'active' ORDER BY priority DESC
  `);
  return stmt.all();
}

// Add channel
function addChannel(name, type, config) {
  const stmt = db.prepare(`
    INSERT INTO channels (name, type, config)
    VALUES (?, ?, ?)
  `);
  // 兼容传对象与传已序列化字符串两种调用方式，避免二次编码。
  const serialized = typeof config === 'string' ? config : JSON.stringify(config || {});
  return stmt.run(name, type, serialized);
}

// ============================================
// 用户认证
// ============================================

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  const [salt, hash] = storedHash.split(':');
  if (!salt || !hash) return false;
  const computed = hashPassword(password, salt);
  const a = Buffer.from(computed, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createUser({ username, email, password, role = 'user' }) {
  const stmt = db.prepare(`
    INSERT INTO users (username, email, password_hash, role)
    VALUES (?, ?, ?, ?)
  `);
  const result = stmt.run(username, email, hashPassword(password), role);
  return { id: result.lastInsertRowid, username, email, role };
}

function findUserByIdentifier(identifier) {
  const stmt = db.prepare(`
    SELECT * FROM users WHERE username = ? OR email = ?
  `);
  return stmt.get(identifier, identifier) || null;
}

function findUserById(id) {
  const stmt = db.prepare('SELECT * FROM users WHERE id = ?');
  return stmt.get(id) || null;
}

function createSession(userId, ttlHours = 24 * 7) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresMs = Date.now() + ttlHours * 3600 * 1000;
  const stmt = db.prepare(`
    INSERT INTO sessions (token, user_id, expires_at)
    VALUES (?, ?, ?)
  `);
  stmt.run(hashToken(token), userId, sqliteNow(new Date(expiresMs)));
  return { token, expiresAt: new Date(expiresMs).toISOString() };
}

function getSession(token) {
  const stmt = db.prepare(`
    SELECT s.*, u.username, u.email, u.role, u.status
    FROM sessions s
    JOIN users u ON s.user_id = u.id
    WHERE s.token = ? AND s.expires_at > ?
  `);
  return stmt.get(hashToken(token), sqliteNow()) || null;
}

function deleteSession(token) {
  const stmt = db.prepare('DELETE FROM sessions WHERE token = ?');
  return stmt.run(hashToken(token));
}

function updateLastLogin(userId) {
  const stmt = db.prepare(`
    UPDATE users SET last_login_at = ? WHERE id = ?
  `);
  return stmt.run(sqliteNow(), userId);
}

// 通过环境变量引导创建管理员，解决「注册恒为 user、后台无人能进」的问题。
// 幂等：已存在则确保角色为 admin，不重复创建。
function ensureBootstrapAdmin() {
  const username = process.env.ADMIN_USERNAME;
  const email = process.env.ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !email || !password) {
    console.warn('[admin] 未设置 ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD，跳过管理员初始化');
    return null;
  }
  const existing = findUserByIdentifier(username) || findUserByIdentifier(email);
  if (existing) {
    if (existing.role !== 'admin') {
      db.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).run(existing.id);
      console.log(`[admin] 已将 ${username} 提升为管理员`);
    }
    return { ...existing, role: 'admin' };
  }
  const admin = createUser({ username, email, password, role: 'admin' });
  console.log(`[admin] 管理员 ${username} 已创建`);
  return admin;
}

module.exports = {
  db,
  initDatabase,
  verifyCode,
  claimCode,
  refundCode,
  claimForRetry,
  createOrder,
  getOrder,
  updateOrderStatus,
  getOrders,
  getStats,
  generateCodes,
  getChannels,
  addChannel,
  hashPassword,
  verifyPassword,
  createUser,
  findUserByIdentifier,
  findUserById,
  createSession,
  getSession,
  deleteSession,
  updateLastLogin,
  ensureBootstrapAdmin,
  hashToken,
  sqliteNow
};
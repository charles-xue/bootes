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

  // 统计表（按日聚合，订单完成时 upsert）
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

  // 订单状态流转审计日志：谁在何时把订单从 A 状态改到 B 状态，为什么
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id VARCHAR(36) NOT NULL,
      from_status VARCHAR(20),
      to_status VARCHAR(20) NOT NULL,
      reason TEXT,
      actor VARCHAR(50) DEFAULT 'system',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id)`);

  // 请求去重（幂等）：submit 重试时返回首次结果，避免重复建单/充值
  db.exec(`
    CREATE TABLE IF NOT EXISTS request_dedup (
      key VARCHAR(64) PRIMARY KEY,
      status VARCHAR(20) DEFAULT 'processing',
      result TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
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

  // 兼容旧库：增量补齐字段（幂等：字段已存在则忽略）
  const migrations = [
    `ALTER TABLE orders ADD COLUMN user_id INTEGER`,
    `ALTER TABLE orders ADD COLUMN attempts INTEGER DEFAULT 0`,
    `ALTER TABLE orders ADD COLUMN refunded_at DATETIME`,
    `ALTER TABLE channels ADD COLUMN success_count INTEGER DEFAULT 0`,
    `ALTER TABLE channels ADD COLUMN fail_count INTEGER DEFAULT 0`,
    `ALTER TABLE channels ADD COLUMN last_success_at DATETIME`,
    `ALTER TABLE channels ADD COLUMN last_fail_at DATETIME`,
    `ALTER TABLE channels ADD COLUMN circuit_open_until DATETIME`,
    // 卡密进价：财务对账计算毛利（售价 - 进价）；旧库补列默认 0，不影响既有数据
    `ALTER TABLE redeem_codes ADD COLUMN cost DECIMAL(10, 2) DEFAULT 0`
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

function updateOrderStatus(orderId, status, errorMessage = null, actor = 'system') {
  return withTransaction(() => {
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
    const result = stmt.run(status, errorMessage, orderId);
    recordOrderEvent(orderId, order.status, status, errorMessage, actor);
    // 终态写入按日统计（completed / failed / refunded 各计一次）
    if (['completed', 'failed', 'refunded'].includes(status)) {
      recordDailyStat(order, status);
    }
    return result;
  });
}

// 记录订单状态流转审计轨迹
function recordOrderEvent(orderId, fromStatus, toStatus, reason = null, actor = 'system') {
  const stmt = db.prepare(`
    INSERT INTO order_events (order_id, from_status, to_status, reason, actor)
    VALUES (?, ?, ?, ?, ?)
  `);
  return stmt.run(orderId, fromStatus, toStatus, reason, actor);
}

function getOrderEvents(orderId) {
  const stmt = db.prepare(`
    SELECT from_status, to_status, reason, actor, created_at
    FROM order_events WHERE order_id = ? ORDER BY id ASC
  `);
  return stmt.all(orderId);
}

// 按日 upsert 统计：以订单「进入终态当天」为口径，金额取卡面价
function recordDailyStat(order, finalStatus) {
  const day = sqliteNow().slice(0, 10);
  const statusCol = finalStatus === 'completed'
    ? 'success_orders'
    : (finalStatus === 'failed' ? 'failed_orders' : null);
  db.prepare(`
    INSERT INTO statistics (date, total_orders) VALUES (?, 1)
    ON CONFLICT(date) DO UPDATE SET total_orders = total_orders + 1
  `).run(day);
  if (statusCol) {
    db.prepare(`UPDATE statistics SET ${statusCol} = ${statusCol} + 1 WHERE date = ?`).run(day);
  }
  if (finalStatus === 'completed') {
    db.prepare(`UPDATE statistics SET total_amount = total_amount + ? WHERE date = ?`)
      .run(order.price || 0, day);
  }
}

// 按日趋势：最近 N 天（含无数据日补零），供管理员分析界面使用
function getDailyStats(days = 7) {
  const rows = db.prepare(`
    SELECT date, total_orders, success_orders, failed_orders, total_amount
    FROM statistics ORDER BY date DESC LIMIT ?
  `).all(Math.max(1, Math.min(days, 90)));
  return rows.reverse();
}

// 分产品/套餐聚合
function getProductStats() {
  return db.prepare(`
    SELECT rc.product_name AS name, COUNT(*) AS orders,
      SUM(CASE WHEN o.status='completed' THEN 1 ELSE 0 END) AS success,
      SUM(CASE WHEN o.status='completed' THEN rc.price ELSE 0 END) AS amount
    FROM orders o LEFT JOIN redeem_codes rc ON rc.id = o.code_id
    GROUP BY rc.product_name ORDER BY orders DESC
  `).all();
}

// 通道健康度：成功/失败次数 + 成功率 + 熔断状态
function getChannelHealth() {
  return db.prepare(`
    SELECT id, name, type, status, priority, success_count, fail_count,
      last_success_at, last_fail_at, circuit_open_until,
      CASE WHEN (success_count + fail_count) > 0
        THEN ROUND(success_count * 100.0 / (success_count + fail_count), 1)
        ELSE NULL END AS success_rate
    FROM channels ORDER BY priority DESC, id ASC
  `).all();
}

// 记录通道调用结果；连续失败达阈值则熔断一段时间（借鉴 sub2api 的账号健康调度）
function recordChannelResult(channelId, success, error = null) {
  return withTransaction(() => {
    const ch = db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId);
    if (!ch) return;
    if (success) {
      db.prepare(`
        UPDATE channels SET success_count = success_count + 1,
          last_success_at = datetime('now'), fail_count = 0, circuit_open_until = NULL
        WHERE id = ?
      `).run(channelId);
    } else {
      const nextFails = (ch.fail_count || 0) + 1;
      const threshold = Number(process.env.CHANNEL_CIRCUIT_THRESHOLD) || 3;
      const cooldownMin = Number(process.env.CHANNEL_CIRCUIT_COOLDOWN_MIN) || 10;
      const openUntil = nextFails >= threshold
        ? sqliteNow(new Date(Date.now() + cooldownMin * 60_000))
        : ch.circuit_open_until;
      db.prepare(`
        UPDATE channels SET fail_count = ?, last_fail_at = datetime('now'),
          circuit_open_until = ? WHERE id = ?
      `).run(nextFails, openUntil, channelId);
      if (error) {
        // 审计：通道失败也进事件表，actor 标记通道名
        db.prepare(`
          INSERT INTO order_events (order_id, from_status, to_status, reason, actor)
          VALUES (?, 'channel', 'failed', ?, ?)
        `).run(`channel:${channelId}`, String(error).slice(0, 500), ch.name);
      }
    }
  });
}

// 过滤出当前未被熔断、且处于 active 的通道
function getHealthyChannels() {
  return db.prepare(`
    SELECT * FROM channels
    WHERE status = 'active'
      AND (circuit_open_until IS NULL OR circuit_open_until <= datetime('now'))
    ORDER BY priority DESC,
      CASE WHEN success_count + fail_count > 0
        THEN success_count * 1.0 / (success_count + fail_count) ELSE 0.5 END DESC,
      id ASC
  `).all();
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

// ============================================
// 请求幂等（submit 重试返回首次结果，避免重复下单/充值）
// ============================================

// 幂等键归一化：把任意长度输入压成固定长度摘要，避免超长/特殊字符入库。
function normIdemKey(key) {
  if (!key) return null;
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

// 尝试占用一个幂等键：返回 true 表示本次请求可执行；false 表示已有请求在处理或已完成。
function acquireIdempotency(key) {
  const k = normIdemKey(key);
  if (!k) return true; // 未提供幂等键则跳过去重
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO request_dedup (key, status) VALUES (?, 'processing')
  `);
  return stmt.run(k).changes === 1;
}

function getIdempotency(key) {
  const k = normIdemKey(key);
  if (!k) return null;
  return db.prepare('SELECT status, result FROM request_dedup WHERE key = ?').get(k) || null;
}

function completeIdempotency(key, result) {
  const k = normIdemKey(key);
  if (!k) return;
  db.prepare(`
    UPDATE request_dedup SET status = 'done', result = ? WHERE key = ?
  `).run(JSON.stringify(result), k);
}

function failIdempotency(key) {
  const k = normIdemKey(key);
  if (!k) return;
  db.prepare('DELETE FROM request_dedup WHERE key = ?').run(k);
}

// 清理过期去重记录（保留 1 小时），可在启动时或定时任务调用
function cleanStaleIdempotency() {
  return db.prepare(`
    DELETE FROM request_dedup
    WHERE created_at < datetime('now', '-1 hour')
  `).run().changes;
}

// 僵尸订单回收：充值进程崩溃/上游永不返回时，订单会永久卡在 processing 且卡密被占用。
// 启动时与定时任务把超过阈值（默认 30 分钟）的 processing 订单置为 failed 并退卡。
function recoverStaleOrders(staleMinutes = 30) {
  return withTransaction(() => {
    const stale = db.prepare(`
      SELECT order_id FROM orders
      WHERE status = 'processing'
        AND created_at < datetime('now', ?)
    `).all(`-${Math.max(1, staleMinutes)} minutes`);
    let recovered = 0;
    for (const { order_id: orderId } of stale) {
      db.prepare(`
        UPDATE orders SET status='failed',
          error_message='订单超时：充值未返回结果，已自动退卡',
          updated_at=datetime('now') WHERE order_id=?
      `).run(orderId);
      recordOrderEvent(orderId, 'processing', 'failed', '超时自动回收', 'recovery');
      const order = getOrder(orderId);
      if (order) recordDailyStat(order, 'failed');
      db.prepare(`
        UPDATE redeem_codes SET status='unused', used_at=NULL, order_id=NULL
        WHERE order_id=?
      `).run(orderId);
      recovered += 1;
    }
    return recovered;
  });
}

// 健康快照：DB 连通性 + 订单积压 + 通道可用数
function getHealthSnapshot() {
  const pending = db.prepare(`SELECT COUNT(*) AS n FROM orders WHERE status='processing'`).get().n;
  const channels = db.prepare(`SELECT COUNT(*) AS n FROM channels WHERE status='active'`).get().n;
  const healthy = db.prepare(`
    SELECT COUNT(*) AS n FROM channels
    WHERE status='active' AND (circuit_open_until IS NULL OR circuit_open_until <= datetime('now'))
  `).get().n;
  return {
    db: 'ok',
    uptimeSeconds: Math.floor(process.uptime()),
    pendingOrders: pending,
    activeChannels: channels,
    healthyChannels: healthy
  };
}

// Generate batch codes
function generateCodes(count, type, productName, price) {
  const n = Math.floor(Number(count));
  const amount = Number(price);
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    throw new Error('生成数量必须是 1-1000 的整数');
  }
  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error('价格必须是非负数');
  }
  if (!type || !productName) {
    throw new Error('商品类型与名称不能为空');
  }
  const generated = [];
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const length = parseInt(process.env.REDEEM_CODE_LENGTH) || 16;

  const stmt = db.prepare(`
    INSERT INTO redeem_codes (code, type, product_name, price)
    VALUES (?, ?, ?, ?)
  `);

  for (let i = 0; i < n; i++) {
    let code = '';
    for (let j = 0; j < length; j++) {
      code += chars.charAt(crypto.randomInt(chars.length));
    }
    generated.push({ code, type, productName, price: amount });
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
  getOrderEvents,
  getOrders,
  getStats,
  getDailyStats,
  getProductStats,
  getChannelHealth,
  getHealthyChannels,
  recordChannelResult,
  acquireIdempotency,
  getIdempotency,
  completeIdempotency,
  failIdempotency,
  cleanStaleIdempotency,
  recoverStaleOrders,
  getHealthSnapshot,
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
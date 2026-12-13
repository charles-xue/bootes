const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const dbPath = process.env.DB_PATH || path.join(__dirname, '../../data/redeem.db');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new DatabaseSync(dbPath);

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

  // 订单表加用户关联
  try {
    db.exec(`ALTER TABLE orders ADD COLUMN user_id INTEGER`);
  } catch (e) {
    // 字段已存在，忽略
  }

  console.log('数据库初始化完成');
}

// Verify redeem code
function verifyCode(code) {
  const stmt = db.prepare(`
    SELECT * FROM redeem_codes 
    WHERE code = ? AND status = 'unused'
  `);
  return stmt.get(code) || null;
}

// Use redeem code
function useCode(code, orderId) {
  const stmt = db.prepare(`
    UPDATE redeem_codes 
    SET status = 'used', used_at = datetime('now'), order_id = ?
    WHERE code = ?
  `);
  return stmt.run(orderId, code);
}

// Create order
function createOrder(orderData) {
  const orderId = crypto.randomUUID();
  const codeInfo = verifyCode(orderData.code);
  if (!codeInfo) {
    throw new Error('卡密无效或已被使用');
  }

  const stmt = db.prepare(`
    INSERT INTO orders (order_id, code_id, user_session, account_email, target_plan, channel)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  stmt.run(orderId, codeInfo.id, orderData.session, orderData.email, codeInfo.product_name, orderData.channel || 'default');

  // Mark code as used
  useCode(orderData.code, orderId);

  return { orderId, productName: codeInfo.product_name };
}

// Get order status
function getOrder(orderId) {
  const stmt = db.prepare('SELECT * FROM orders WHERE order_id = ?');
  return stmt.get(orderId) || null;
}

// Update order status
function updateOrderStatus(orderId, status, errorMessage = null) {
  const stmt = db.prepare(`
    UPDATE orders 
    SET status = ?, error_message = ?, updated_at = datetime('now')
    ${status === 'completed' ? ', completed_at = datetime(\'now\')' : ''}
    WHERE order_id = ?
  `);
  return stmt.run(status, errorMessage, orderId);
}

// Get all orders (admin)
function getOrders(limit = 100, offset = 0) {
  const stmt = db.prepare(`
    SELECT o.*, rc.code, rc.product_name as product_name
    FROM orders o
    LEFT JOIN redeem_codes rc ON o.order_id = rc.order_id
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
    LEFT JOIN redeem_codes rc ON o.order_id = rc.order_id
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
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    generated.push({ code, type, productName, price });
  }

  db.exec('BEGIN');
  try {
    for (const item of generated) {
      stmt.run(item.code, item.type, item.productName, item.price);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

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
  return stmt.run(name, type, JSON.stringify(config));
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
  const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
  const stmt = db.prepare(`
    INSERT INTO sessions (token, user_id, expires_at)
    VALUES (?, ?, ?)
  `);
  stmt.run(token, userId, expiresAt);
  return { token, expiresAt };
}

function getSession(token) {
  const stmt = db.prepare(`
    SELECT s.*, u.username, u.email, u.role, u.status
    FROM sessions s
    JOIN users u ON s.user_id = u.id
    WHERE s.token = ? AND s.expires_at > datetime('now')
  `);
  return stmt.get(token) || null;
}

function deleteSession(token) {
  const stmt = db.prepare('DELETE FROM sessions WHERE token = ?');
  return stmt.run(token);
}

function updateLastLogin(userId) {
  const stmt = db.prepare(`
    UPDATE users SET last_login_at = datetime('now') WHERE id = ?
  `);
  return stmt.run(userId);
}

module.exports = {
  db,
  initDatabase,
  verifyCode,
  useCode,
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
  updateLastLogin
};
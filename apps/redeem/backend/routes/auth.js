const express = require('express');
const router = express.Router();
const db = require('../db');
const { rateLimit } = require('../middleware/rateLimit');

// 登录/注册限流，抵御撞库
const authLimiter = rateLimit({ windowMs: 60_000, max: 10, key: 'auth' });

// 认证中间件
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  if (!token) {
    return res.status(401).json({ error: '请先登录' });
  }

  const session = db.getSession(token);
  if (!session) {
    return res.status(401).json({ error: '登录已过期，请重新登录' });
  }

  if (session.status !== 'active') {
    return res.status(403).json({ error: '账号已被禁用' });
  }

  req.user = {
    id: session.user_id,
    username: session.username,
    email: session.email,
    role: session.role
  };
  req.token = token;
  next();
}

// 管理员中间件
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: '需要管理员权限' });
  }
  next();
}

// 注册
router.post('/register', authLimiter, (req, res) => {
  try {
    const { username, email, password } = req.body;

    if (!username || !email || !password) {
      return res.status(400).json({ error: '请填写完整信息' });
    }

    if (username.length < 3 || username.length > 20) {
      return res.status(400).json({ error: '用户名需要 3-20 个字符' });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: '密码至少 6 位' });
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: '邮箱格式不正确' });
    }

    const existing = db.findUserByIdentifier(username) || db.findUserByIdentifier(email);
    if (existing) {
      return res.status(409).json({ error: '用户名或邮箱已被注册' });
    }

    const user = db.createUser({ username, email, password });
    const session = db.createSession(user.id);

    res.json({
      success: true,
      data: {
        token: session.token,
        expiresAt: session.expiresAt,
        user: { id: user.id, username: user.username, email: user.email, role: user.role }
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 登录
router.post('/login', authLimiter, (req, res) => {
  try {
    const { identifier, password } = req.body;

    if (!identifier || !password) {
      return res.status(400).json({ error: '请输入账号和密码' });
    }

    const user = db.findUserByIdentifier(identifier);
    if (!user || !db.verifyPassword(password, user.password_hash)) {
      return res.status(401).json({ error: '账号或密码错误' });
    }

    if (user.status !== 'active') {
      return res.status(403).json({ error: '账号已被禁用' });
    }

    db.updateLastLogin(user.id);
    const session = db.createSession(user.id);

    res.json({
      success: true,
      data: {
        token: session.token,
        expiresAt: session.expiresAt,
        user: { id: user.id, username: user.username, email: user.email, role: user.role }
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 退出登录
router.post('/logout', requireAuth, (req, res) => {
  db.deleteSession(req.token);
  res.json({ success: true, message: '已退出登录' });
});

// 当前用户信息
router.get('/me', requireAuth, (req, res) => {
  res.json({ success: true, data: { user: req.user } });
});

module.exports = router;
module.exports.requireAuth = requireAuth;
module.exports.requireAdmin = requireAdmin;
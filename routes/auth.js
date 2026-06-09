const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();
const db = require('../db/db');
const auditLogger = require('../services/auditLogger');
const { loginLimiter } = require('../middleware/rateLimit');
const logger = require('../services/logger');

// Staff login page
router.get('/login', (req, res) => {
  if (req.session && req.session.userId && req.session.role !== 'introducer') {
    return res.redirect('/admin');
  }
  res.render('login', {
    error: null,
    timeout: req.query.timeout === '1',
  });
});

// Staff login POST
router.post('/login', loginLimiter, async (req, res) => {
  const { email: emailOrUsername, password } = req.body;
  const ip = req.ip;

  if (!emailOrUsername || !password) {
    return res.render('login', { error: 'Username/email and password are required.', timeout: false });
  }

  try {
    const result = await db.query(
      `SELECT u.user_id, u.email, u.username, u.password_hash, u.role, u.full_name, u.active,
              u.introducer_id, i.company_name as introducer_company
       FROM users u
       LEFT JOIN introducers i ON u.introducer_id = i.introducer_id
       WHERE u.email = $1 OR u.username = $1`,
      [emailOrUsername.toLowerCase().trim()]
    );

    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      await auditLogger.log({
        eventType: 'login_failed',
        userId: user ? user.user_id : null,
        description: `Failed login attempt for: ${emailOrUsername}`,
        ipAddress: ip,
        metadata: { login: emailOrUsername },
      });
      return res.render('login', { error: 'Invalid email or password.', timeout: false });
    }

    if (!user.active) {
      return res.render('login', { error: 'Your account has been deactivated. Please contact your administrator.', timeout: false });
    }

    // Introducers must use the portal login
    if (user.role === 'introducer') {
      return res.redirect('/portal/login');
    }

    req.session.regenerate((err) => {
      if (err) {
        logger.error('Session regeneration failed', { error: err.message });
        return res.render('login', { error: 'Login failed. Please try again.', timeout: false });
      }

      req.session.userId = user.user_id;
      req.session.role = user.role;
      req.session.fullName = user.full_name;
      req.session.email = user.email;

      req.session.save((saveErr) => {
        if (saveErr) logger.error('Session save failed after staff login', { error: saveErr.message });

        db.query('UPDATE users SET last_login = NOW() WHERE user_id = $1', [user.user_id]).catch(() => {});

        auditLogger.log({
          eventType: 'login_success',
          userId: user.user_id,
          description: `Staff login: ${user.full_name} (${user.role})`,
          ipAddress: ip,
        });

        const returnTo = req.session.returnTo || '/admin';
        delete req.session.returnTo;
        res.redirect(returnTo);
      });
    });
  } catch (err) {
    logger.error('Login error', { error: err.message });
    res.render('login', { error: 'An error occurred. Please try again.', timeout: false });
  }
});

// Staff logout
router.post('/logout', (req, res) => {
  const userId = req.session.userId;
  const ip = req.ip;

  auditLogger.log({
    eventType: 'logout',
    userId,
    description: 'User logged out',
    ipAddress: ip,
  });

  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.redirect('/login');
  });
});

// Portal login page (introducers)
router.get('/portal/login', (req, res) => {
  if (req.session && req.session.userId && req.session.role === 'introducer') {
    return res.redirect('/portal');
  }
  res.render('portal/login', {
    error: null,
    timeout: req.query.timeout === '1',
  });
});

// Portal login POST
router.post('/portal/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body;
  const ip = req.ip;

  if (!email || !password) {
    return res.render('portal/login', { error: 'Email or username and password are required.', timeout: false });
  }

  const credential = email.toLowerCase().trim();

  try {
    // Accept email OR username
    const result = await db.query(
      `SELECT u.user_id, u.email, u.password_hash, u.role, u.full_name, u.active,
              u.introducer_id, i.company_name as introducer_company, i.contact_name
       FROM users u
       LEFT JOIN introducers i ON u.introducer_id = i.introducer_id
       WHERE (u.email = $1 OR u.username = $1) AND u.role = 'introducer'`,
      [credential]
    );

    const user = result.rows[0];

    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      await auditLogger.log({
        eventType: 'login_failed',
        userId: user ? user.user_id : null,
        description: `Failed portal login attempt: ${credential}`,
        ipAddress: ip,
        metadata: { credential },
      });
      return res.render('portal/login', { error: 'Invalid email, username or password.', timeout: false });
    }

    if (!user.active) {
      return res.render('portal/login', { error: 'Your account has been deactivated. Please contact Systemize Solutions.', timeout: false });
    }

    req.session.regenerate((err) => {
      if (err) {
        logger.error('Session regeneration failed', { error: err.message });
        return res.render('portal/login', { error: 'Login failed. Please try again.', timeout: false });
      }

      req.session.userId = user.user_id;
      req.session.role = user.role;
      req.session.fullName = user.full_name;
      req.session.email = user.email;
      req.session.introducerId = user.introducer_id;
      req.session.introducerCompany = user.introducer_company;
      req.session.company = user.introducer_company;

      req.session.save((saveErr) => {
        if (saveErr) logger.error('Session save failed after portal login', { error: saveErr.message });

        db.query('UPDATE users SET last_login = NOW() WHERE user_id = $1', [user.user_id]).catch(() => {});

        auditLogger.log({
          eventType: 'login_success',
          userId: user.user_id,
          description: `Introducer portal login: ${user.full_name} (${user.introducer_company})`,
          ipAddress: ip,
        });

        res.redirect('/portal');
      });
    });
  } catch (err) {
    logger.error('Portal login error', { error: err.message });
    res.render('portal/login', { error: 'An error occurred. Please try again.', timeout: false });
  }
});

// Portal logout
router.post('/portal/logout', (req, res) => {
  const userId = req.session.userId;
  const ip = req.ip;

  auditLogger.log({
    eventType: 'logout',
    userId,
    description: 'Introducer logged out',
    ipAddress: ip,
  });

  req.session.destroy(() => {
    res.clearCookie('connect.sid');
    res.redirect('/portal/login');
  });
});

module.exports = router;

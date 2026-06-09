const express = require('express');
const router = express.Router();
const bcrypt = require('bcrypt');
const db = require('../db/db');
const auditLogger = require('../services/auditLogger');
const { requireStaffAuth } = require('../middleware/requireAuth');
const { requireRole, requireMinRole } = require('../middleware/requireRole');
const logger = require('../services/logger');

router.use(requireStaffAuth);

// GET /admin — dashboard
router.get('/', async (req, res) => {
  try {
    const [statusCounts, recentCases, slaBreaches, pendingPayments, introducerBreakdown, monthlySubmissions, awaitingAction, solicitorBreakdown] = await Promise.all([
      db.query(`SELECT status, COUNT(*) as count FROM cases GROUP BY status`),
      db.query(`
        SELECT c.case_id, c.reference, c.client_name, c.status, c.submitted_at, c.updated_at,
               i.company_name as introducer_name, u.full_name as handler_name
        FROM cases c
        LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
        LEFT JOIN users u ON c.assigned_handler_id = u.user_id
        ORDER BY c.updated_at DESC LIMIT 10
      `),
      db.query(`
        SELECT c.case_id, c.reference, c.client_name, c.status, c.sla_deadline,
               u.full_name as handler_name
        FROM cases c
        LEFT JOIN users u ON c.assigned_handler_id = u.user_id
        WHERE c.sla_deadline < NOW() AND c.status NOT IN ('paid', 'rejected', 'clawback')
        ORDER BY c.sla_deadline LIMIT 10
      `),
      db.query(`
        SELECT COUNT(*) as count, COALESCE(SUM(fee_amount),0) as total
        FROM payments WHERE status = 'pending'
      `),
      db.query(`
        SELECT i.company_name, COUNT(c.case_id) as total_cases,
               COUNT(CASE WHEN c.status NOT IN ('rejected','clawback') THEN 1 END) as active_cases,
               COUNT(CASE WHEN c.status = 'paid' THEN 1 END) as paid_cases
        FROM introducers i
        LEFT JOIN cases c ON c.introducer_id = i.introducer_id
        WHERE i.active = TRUE
        GROUP BY i.introducer_id, i.company_name
        ORDER BY active_cases DESC LIMIT 10
      `),
      db.query(`
        SELECT DATE_TRUNC('month', submitted_at) as month, COUNT(*) as count
        FROM cases
        WHERE submitted_at >= NOW() - interval '6 months'
        GROUP BY 1 ORDER BY 1
      `),
      db.query(`
        SELECT c.case_id, c.reference, c.client_name, c.status, c.submitted_at,
               i.company_name as introducer_name
        FROM cases c
        LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
        WHERE c.status IN ('submitted','awaiting_review','accepted','survey_completed','retained')
          AND c.assigned_handler_id IS NULL
        ORDER BY c.submitted_at
        LIMIT 8
      `),
      db.query(`
        SELECT sf.firm_name,
               COUNT(c.case_id) as total_cases,
               COUNT(CASE WHEN c.status IN ('sent_to_solicitor','with_solicitor') THEN 1 END) as active_cases,
               COUNT(CASE WHEN c.status = 'signed_up' THEN 1 END) as signed_up,
               COUNT(CASE WHEN c.status = 'paid' THEN 1 END) as paid_cases,
               COALESCE(SUM(CASE WHEN p.status = 'pending' THEN p.fee_amount END), 0) as pending_fees,
               COALESCE(SUM(CASE WHEN p.status = 'paid' THEN p.fee_amount END), 0) as paid_fees
        FROM solicitor_firms sf
        LEFT JOIN cases c ON c.firm_id = sf.firm_id
        LEFT JOIN payments p ON p.case_id = c.case_id
        WHERE sf.active = TRUE
        GROUP BY sf.firm_id, sf.firm_name
        ORDER BY total_cases DESC
      `),
    ]);

    const ALL_STATUSES = [
      'submitted', 'awaiting_review', 'more_info_required', 'pending_fraud_review',
      'accepted', 'sent_to_triage', 'survey_completed', 'cfa_sent', 'retained',
      'sent_to_solicitor', 'with_solicitor', 'signed_up', 'paid', 'rejected', 'clawback',
    ];
    const countMap = {};
    statusCounts.rows.forEach(r => { countMap[r.status] = parseInt(r.count); });
    const allStatusCounts = ALL_STATUSES.map(s => ({ status: s, count: countMap[s] || 0 }));

    const totalActive = allStatusCounts
      .filter(s => !['paid','rejected','clawback'].includes(s.status))
      .reduce((sum, s) => sum + s.count, 0);
    const totalPaid = countMap['paid'] || 0;

    res.render('admin/dashboard', {
      statusCounts: allStatusCounts,
      recentCases: recentCases.rows,
      slaBreaches: slaBreaches.rows,
      pendingPayments: pendingPayments.rows[0],
      introducerBreakdown: introducerBreakdown.rows,
      solicitorBreakdown: solicitorBreakdown.rows,
      monthlySubmissions: monthlySubmissions.rows,
      awaitingAction: awaitingAction.rows,
      totalActive,
      totalPaid,
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    logger.error('Admin dashboard error', { error: err.message });
    res.status(500).render('error', { message: 'Failed to load dashboard.' });
  }
});

// GET /admin/users — user management (admin only)
router.get('/users', requireRole('admin'), async (req, res) => {
  try {
    const users = await db.query(`
      SELECT u.user_id, u.username, u.email, u.full_name, u.role, u.active, u.last_login, u.created_at,
             i.company_name as introducer_company
      FROM users u
      LEFT JOIN introducers i ON u.introducer_id = i.introducer_id
      ORDER BY u.role, u.full_name
    `);

    const introducers = await db.query('SELECT introducer_id, company_name FROM introducers WHERE active = TRUE ORDER BY company_name');

    res.render('admin/users', {
      users: users.rows,
      introducers: introducers.rows,
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    res.status(500).render('error', { message: 'Failed to load users.' });
  }
});

// POST /admin/users — create user (admin only)
router.post('/users', requireRole('admin'), async (req, res) => {
  const { full_name, email, username, password, role, introducer_id } = req.body;

  if (!password || password.length < 12) {
    return res.status(400).json({ error: 'Password must be at least 12 characters.' });
  }

  const pwdPattern = /^(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d])/;
  if (!pwdPattern.test(password)) {
    return res.status(400).json({ error: 'Password must include uppercase, number, and special character.' });
  }

  try {
    const hash = await bcrypt.hash(password, 12);
    const result = await db.query(
      `INSERT INTO users (full_name, email, username, password_hash, role, introducer_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING user_id`,
      [full_name, email.toLowerCase(), username, hash, role, introducer_id || null, req.session.userId]
    );

    await auditLogger.log({
      eventType: 'user_created',
      userId: req.session.userId,
      description: `User account created: ${email} (${role})`,
      ipAddress: req.ip,
      metadata: { new_user_id: result.rows[0].user_id, role },
    });

    res.json({ success: true, user_id: result.rows[0].user_id });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Email or username already exists.' });
    }
    res.status(500).json({ error: 'Failed to create user.' });
  }
});

// PUT /admin/users/:id/deactivate (admin only)
router.put('/users/:id/deactivate', requireRole('admin'), async (req, res) => {
  const targetId = parseInt(req.params.id);
  if (targetId === req.session.userId) {
    return res.status(400).json({ error: 'You cannot deactivate your own account.' });
  }

  try {
    await db.query('UPDATE users SET active = FALSE WHERE user_id = $1', [targetId]);

    await auditLogger.log({
      eventType: 'user_deactivated',
      userId: req.session.userId,
      description: `User account deactivated: ID ${targetId}`,
      ipAddress: req.ip,
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to deactivate user.' });
  }
});

// GET /admin/audit-log (admin only)
router.get('/audit-log', requireRole('admin'), async (req, res) => {
  try {
    const { page = 1, limit = 100, event_type, case_id, user_id } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const conditions = [];
    const params = [];

    if (event_type) { params.push(event_type); conditions.push(`al.event_type = $${params.length}`); }
    if (case_id) { params.push(case_id); conditions.push(`al.case_id = $${params.length}`); }
    if (user_id) { params.push(user_id); conditions.push(`al.user_id = $${params.length}`); }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    params.push(parseInt(limit), offset);

    const result = await db.query(`
      SELECT al.*, u.full_name as user_name
      FROM audit_log al
      LEFT JOIN users u ON al.user_id = u.user_id
      ${where}
      ORDER BY al.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `, params);

    res.render('admin/audit-log', {
      entries: result.rows,
      filters: req.query,
      page: parseInt(page),
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    res.status(500).render('error', { message: 'Failed to load audit log.' });
  }
});

// GET /admin/introducer-management
router.get('/introducers', requireRole('admin'), async (req, res) => {
  try {
    const result = await db.query(`
      SELECT i.*,
             COUNT(DISTINCT c.case_id) as total_cases,
             COUNT(DISTINCT u.user_id) as total_users
      FROM introducers i
      LEFT JOIN cases c ON c.introducer_id = i.introducer_id
      LEFT JOIN users u ON u.introducer_id = i.introducer_id AND u.role = 'introducer'
      GROUP BY i.introducer_id
      ORDER BY i.company_name
    `);

    res.render('admin/introducers', {
      introducers: result.rows,
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    res.status(500).render('error', { message: 'Failed to load introducers.' });
  }
});

// POST /admin/introducers — create introducer
router.post('/introducers', requireRole('admin'), async (req, res) => {
  const { company_name, contact_name, contact_email, phone, payment_terms_days, fee_per_case } = req.body;

  try {
    const result = await db.query(
      'INSERT INTO introducers (company_name, contact_name, contact_email, phone, payment_terms_days, fee_per_case) VALUES ($1,$2,$3,$4,$5,$6) RETURNING introducer_id',
      [company_name, contact_name, contact_email, phone || null, parseInt(payment_terms_days) || 30, fee_per_case ? parseFloat(fee_per_case) : null]
    );

    await auditLogger.log({
      eventType: 'introducer_created',
      userId: req.session.userId,
      description: `Introducer created: ${company_name}`,
      ipAddress: req.ip,
    });

    res.json({ success: true, introducer_id: result.rows[0].introducer_id });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create introducer.' });
  }
});

// PUT /admin/introducers/:id — update introducer fee/terms (admin only)
router.put('/introducers/:id', requireRole('admin'), async (req, res) => {
  const id = parseInt(req.params.id);
  const { fee_per_case, payment_terms_days } = req.body;
  try {
    await db.query(
      'UPDATE introducers SET fee_per_case=$1, payment_terms_days=$2 WHERE introducer_id=$3',
      [fee_per_case ? parseFloat(fee_per_case) : null, parseInt(payment_terms_days) || 30, id]
    );
    await auditLogger.log({ eventType: 'introducer_updated', userId: req.session.userId, description: `Introducer ${id} fee updated to £${fee_per_case}` });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update introducer.' });
  }
});

// GET /admin/staff-activity (admin only)
router.get('/staff-activity', requireRole('admin'), async (req, res) => {
  try {
    const { user_id, action, from_date, to_date, page = 1 } = req.query;
    const limit = 100;
    const offset = (parseInt(page) - 1) * limit;
    const conditions = [];
    const params = [];

    if (user_id) { params.push(parseInt(user_id)); conditions.push(`sal.user_id = $${params.length}`); }
    if (action) { params.push(`%${action}%`); conditions.push(`sal.action ILIKE $${params.length}`); }
    if (from_date) { params.push(from_date); conditions.push(`sal.created_at::date >= $${params.length}`); }
    if (to_date) { params.push(to_date); conditions.push(`sal.created_at::date <= $${params.length}`); }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    params.push(limit, offset);

    const [entriesResult, staffResult] = await Promise.all([
      db.query(`
        SELECT sal.*, u.full_name as user_name
        FROM staff_activity_log sal
        LEFT JOIN users u ON sal.user_id = u.user_id
        ${where}
        ORDER BY sal.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}
      `, params),
      db.query("SELECT user_id, full_name FROM users WHERE role != 'introducer' ORDER BY full_name"),
    ]);

    res.render('admin/staff-activity', {
      entries: entriesResult.rows,
      staff: staffResult.rows,
      filters: req.query,
      page: parseInt(page),
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    res.status(500).render('error', { message: 'Failed to load staff activity log.' });
  }
});

// GET /admin/notifications — notification bell data
router.get('/notifications', async (req, res) => {
  try {
    const result = await db.query(
      'SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20',
      [req.session.userId]
    );
    const unread = result.rows.filter(n => !n.read).length;
    res.json({ notifications: result.rows, unread });
  } catch (err) {
    res.status(500).json({ notifications: [], unread: 0 });
  }
});

// POST /admin/notifications/:id/read
router.post('/notifications/:id/read', async (req, res) => {
  await db.query(
    'UPDATE notifications SET read = TRUE WHERE notification_id = $1 AND user_id = $2',
    [parseInt(req.params.id), req.session.userId]
  ).catch(() => {});
  res.json({ success: true });
});

module.exports = router;

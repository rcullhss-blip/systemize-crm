const express = require('express');
const router = express.Router();
const db = require('../db/db');
const { encryptFirmKey } = require('../services/encryptionService');
const auditLogger = require('../services/auditLogger');
const { requireStaffAuth } = require('../middleware/requireAuth');
const { requireRole } = require('../middleware/requireRole');
const logger = require('../services/logger');

// All routes require admin
router.use(requireStaffAuth, requireRole('admin'));

// GET /admin/firms
router.get('/', async (req, res) => {
  try {
    const firms = await db.query(`
      SELECT sf.*,
             COUNT(DISTINCT de.dispatch_id) as total_dispatches,
             COUNT(DISTINCT de.dispatch_id) FILTER (WHERE de.status = 'downloaded') as total_downloaded,
             MAX(de.dispatched_at) as last_dispatch_at
      FROM solicitor_firms sf
      LEFT JOIN dispatch_events de ON de.firm_id = sf.firm_id
      GROUP BY sf.firm_id
      ORDER BY sf.firm_name
    `);

    res.render('admin/firms', {
      firms: firms.rows,
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    logger.error('Firms list error', { error: err.message });
    res.status(500).render('error', { message: 'Failed to load firms.' });
  }
});

// POST /admin/firms — create firm
router.post('/', async (req, res) => {
  const { firm_name, contact_name, contact_email, dispatch_mode, api_endpoint, api_key, auto_assign_london, link_expiry_days } = req.body;

  try {
    const encryptedKey = api_key ? encryptFirmKey(api_key) : null;

    const result = await db.query(
      `INSERT INTO solicitor_firms (firm_name, contact_name, contact_email, dispatch_mode, api_endpoint, api_key_encrypted, auto_assign_london, link_expiry_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING firm_id`,
      [firm_name, contact_name || null, contact_email, dispatch_mode || 'secure_link',
       api_endpoint || null, encryptedKey, auto_assign_london === 'true', parseInt(link_expiry_days) || 7]
    );

    await auditLogger.log({
      eventType: 'firm_created',
      userId: req.session.userId,
      description: `Solicitor firm created: ${firm_name}`,
      ipAddress: req.ip,
      metadata: { firm_id: result.rows[0].firm_id, firm_name },
    });

    res.json({ success: true, firm_id: result.rows[0].firm_id });
  } catch (err) {
    logger.error('Firm create error', { error: err.message });
    res.status(500).json({ error: 'Failed to create firm.' });
  }
});

// PUT /admin/firms/:id — update firm
router.put('/:id', async (req, res) => {
  const firmId = parseInt(req.params.id);
  const { firm_name, contact_name, contact_email, dispatch_mode, api_endpoint, api_key, auto_assign_london, link_expiry_days, active } = req.body;

  try {
    const existing = await db.query('SELECT api_key_encrypted FROM solicitor_firms WHERE firm_id = $1', [firmId]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Firm not found.' });

    const encryptedKey = api_key ? encryptFirmKey(api_key) : existing.rows[0].api_key_encrypted;

    await db.query(
      `UPDATE solicitor_firms SET firm_name=$1, contact_name=$2, contact_email=$3, dispatch_mode=$4,
       api_endpoint=$5, api_key_encrypted=$6, auto_assign_london=$7, link_expiry_days=$8, active=$9
       WHERE firm_id=$10`,
      [firm_name, contact_name || null, contact_email, dispatch_mode,
       api_endpoint || null, encryptedKey, auto_assign_london === 'true',
       parseInt(link_expiry_days) || 7, active !== 'false', firmId]
    );

    await auditLogger.log({
      eventType: 'firm_updated',
      userId: req.session.userId,
      description: `Solicitor firm updated: ${firm_name} (ID ${firmId})`,
      ipAddress: req.ip,
      metadata: { firm_id: firmId },
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update firm.' });
  }
});

// GET /admin/firms/:id/history
router.get('/:id/history', async (req, res) => {
  const firmId = parseInt(req.params.id);
  try {
    const result = await db.query(`
      SELECT de.dispatch_id, de.dispatch_mode, de.status, de.dispatched_at,
             de.pack_downloaded_at, de.api_response_code, de.retry_count,
             c.reference, c.client_name
      FROM dispatch_events de
      JOIN cases c ON de.case_id = c.case_id
      WHERE de.firm_id = $1
      ORDER BY de.dispatched_at DESC
    `, [firmId]);

    res.json({ dispatches: result.rows });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load firm history.' });
  }
});

module.exports = router;

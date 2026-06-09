const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db/db');
const auditLogger = require('../services/auditLogger');
const emailService = require('../services/emailService');
const { requireStaffAuth } = require('../middleware/requireAuth');
const { requireRole, requireMinRole } = require('../middleware/requireRole');
const logger = require('../services/logger');

const ALLOWED_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/heic', 'image/heif',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

const adminDocStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'), 'pending');
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${crypto.randomBytes(16).toString('hex')}${ext}`);
  },
});
const adminDocUpload = multer({
  storage: adminDocStorage,
  limits: { fileSize: (parseInt(process.env.MAX_UPLOAD_SIZE_MB) || 50) * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME_TYPES.includes(file.mimetype)),
});

// All routes require staff auth
router.use(requireStaffAuth);

// GET /admin/cases — case list
router.get('/', async (req, res) => {
  try {
    const {
      introducer_id, status, handler_id, firm_id, postcode_prefix,
      date_from, date_to, dispatch_status, fraud_flag, vulnerability_flag,
      sla_status, sort = 'submitted_at', order = 'desc',
      page = 1, limit = 50,
    } = req.query;

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const params = [];
    const conditions = [];

    if (introducer_id) { params.push(introducer_id); conditions.push(`c.introducer_id = $${params.length}`); }
    if (status) {
      const statuses = Array.isArray(status) ? status : [status];
      params.push(statuses);
      conditions.push(`c.status = ANY($${params.length})`);
    }
    if (handler_id) { params.push(handler_id); conditions.push(`c.assigned_handler_id = $${params.length}`); }
    if (firm_id) { params.push(firm_id); conditions.push(`c.firm_id = $${params.length}`); }
    if (postcode_prefix) { params.push(`${postcode_prefix.toUpperCase()}%`); conditions.push(`c.client_postcode ILIKE $${params.length}`); }
    if (date_from) { params.push(date_from); conditions.push(`c.submitted_at >= $${params.length}`); }
    if (date_to) { params.push(date_to); conditions.push(`c.submitted_at <= $${params.length}::date + interval '1 day'`); }
    if (fraud_flag === 'yes') conditions.push('c.fraud_flag = TRUE');
    if (fraud_flag === 'no') conditions.push('c.fraud_flag = FALSE');
    if (vulnerability_flag === 'yes') conditions.push('c.vulnerability_flag = TRUE');
    if (vulnerability_flag === 'no') conditions.push('c.vulnerability_flag = FALSE');

    if (dispatch_status) {
      params.push(dispatch_status);
      conditions.push(`(SELECT de.status FROM dispatch_events de WHERE de.case_id = c.case_id ORDER BY de.dispatched_at DESC LIMIT 1) = $${params.length}`);
    }
    if (sla_status === 'breached') conditions.push('c.sla_deadline < NOW()');
    if (sla_status === 'approaching') conditions.push('c.sla_deadline BETWEEN NOW() AND NOW() + interval \'48 hours\'');
    if (sla_status === 'on_track') conditions.push('c.sla_deadline > NOW() + interval \'48 hours\'');

    const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

    const allowedSorts = {
      submitted_at: 'c.submitted_at',
      updated_at: 'c.updated_at',
      sla_deadline: 'c.sla_deadline',
      client_name: 'c.client_name',
      days_since: 'c.submitted_at',
    };
    const sortCol = allowedSorts[sort] || 'c.submitted_at';
    const sortDir = order === 'asc' ? 'ASC' : 'DESC';

    const query = `
      SELECT
        c.case_id, c.reference, c.client_name, c.client_postcode,
        c.status, c.fraud_flag, c.vulnerability_flag,
        c.submitted_at, c.updated_at, c.sla_deadline,
        i.company_name as introducer_name,
        u.full_name as handler_name,
        sf.firm_name,
        NOW() - c.submitted_at as time_since_submission,
        (SELECT de.status FROM dispatch_events de WHERE de.case_id = c.case_id ORDER BY de.dispatched_at DESC LIMIT 1) as dispatch_status
      FROM cases c
      LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
      LEFT JOIN users u ON c.assigned_handler_id = u.user_id
      LEFT JOIN solicitor_firms sf ON c.firm_id = sf.firm_id
      ${whereClause}
      ORDER BY ${sortCol} ${sortDir}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;

    params.push(parseInt(limit), offset);
    const result = await db.query(query, params);

    const countQuery = `SELECT COUNT(*) FROM cases c ${whereClause}`;
    const countResult = await db.query(countQuery, params.slice(0, -2));
    const total = parseInt(countResult.rows[0].count);

    // Fetch filter options
    const [introducers, handlers, firms] = await Promise.all([
      db.query('SELECT introducer_id, company_name FROM introducers WHERE active = TRUE ORDER BY company_name'),
      db.query("SELECT user_id, full_name FROM users WHERE role IN ('handler', 'senior_handler', 'admin') AND active = TRUE ORDER BY full_name"),
      db.query('SELECT firm_id, firm_name FROM solicitor_firms WHERE active = TRUE ORDER BY firm_name'),
    ]);

    res.render('admin/case-list', {
      cases: result.rows,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      filters: req.query,
      introducers: introducers.rows,
      handlers: handlers.rows,
      firms: firms.rows,
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    logger.error('Case list error', { error: err.message });
    res.status(500).render('error', { message: 'Failed to load cases.' });
  }
});

// POST /admin/cases/:id/generate-link — build pack and return shareable download URL (no status change)
router.post('/:id/generate-link', requireMinRole('handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  try {
    const { buildPack } = require('../services/packBuilder');
    const { zipPath } = await buildPack(caseId);

    const token = crypto.randomBytes(48).toString('hex');
    const expiryDays = parseInt(process.env.PACK_DEFAULT_EXPIRY_DAYS) || 7;
    const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000);

    const firmResult = await db.query('SELECT firm_id FROM cases WHERE case_id = $1', [caseId]);
    const firmId = firmResult.rows[0]?.firm_id || null;

    await db.query(
      `INSERT INTO dispatch_events (case_id, firm_id, dispatch_mode, pack_token, pack_file_path, pack_expires_at, dispatched_by, status)
       VALUES ($1, $2, 'secure_link', $3, $4, $5, $6, 'sent')`,
      [caseId, firmId, token, zipPath, expiresAt, req.session.userId]
    );

    await auditLogger.log({
      eventType: 'manual_link_generated',
      caseId,
      userId: req.session.userId,
      ipAddress: req.ip,
    });

    const baseUrl = process.env.BASE_URL || process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`;
    res.json({
      success: true,
      url: `${baseUrl}/pack/download/${token}`,
      expires: expiresAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
    });
  } catch (err) {
    logger.error('Generate link error', { error: err.message, caseId });
    res.status(500).json({ error: err.message || 'Failed to generate link.' });
  }
});

// GET /admin/cases/export — CSV export (must be before /:id)
router.get('/export', requireMinRole('senior_handler'), async (req, res) => {
  try {
    const {
      introducer_id, status, handler_id, firm_id, postcode_prefix,
      date_from, date_to, fraud_flag, vulnerability_flag,
    } = req.query;
    const params = [];
    const conditions = [];
    if (introducer_id) { params.push(introducer_id); conditions.push(`c.introducer_id = $${params.length}`); }
    if (status) { const statuses = Array.isArray(status) ? status : [status]; params.push(statuses); conditions.push(`c.status = ANY($${params.length})`); }
    if (handler_id) { params.push(handler_id); conditions.push(`c.assigned_handler_id = $${params.length}`); }
    if (firm_id) { params.push(firm_id); conditions.push(`c.firm_id = $${params.length}`); }
    if (postcode_prefix) { params.push(`${postcode_prefix.toUpperCase()}%`); conditions.push(`c.client_postcode ILIKE $${params.length}`); }
    if (date_from) { params.push(date_from); conditions.push(`c.submitted_at >= $${params.length}`); }
    if (date_to) { params.push(date_to); conditions.push(`c.submitted_at <= $${params.length}::date + interval '1 day'`); }
    if (fraud_flag === 'yes') conditions.push('c.fraud_flag = TRUE');
    if (fraud_flag === 'no') conditions.push('c.fraud_flag = FALSE');
    if (vulnerability_flag === 'yes') conditions.push('c.vulnerability_flag = TRUE');
    const whereClause = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

    const result = await db.query(`
      SELECT c.reference, c.client_name, c.client_phone, c.client_email,
             c.client_address_line1, c.client_town, c.client_postcode,
             c.landlord_name, c.property_type, c.bedrooms, c.tenancy_start,
             c.rent_arrears, c.previous_complaints, c.status,
             c.submitted_at, c.updated_at, c.sla_deadline,
             c.fraud_flag, c.vulnerability_flag,
             i.company_name as introducer, u.full_name as handler, sf.firm_name as solicitor
      FROM cases c
      LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
      LEFT JOIN users u ON c.assigned_handler_id = u.user_id
      LEFT JOIN solicitor_firms sf ON c.firm_id = sf.firm_id
      ${whereClause}
      ORDER BY c.submitted_at DESC
    `, params);

    const headers = ['Reference','Client Name','Phone','Email','Address','Town','Postcode','Landlord','Property Type','Bedrooms','Tenancy Start','Rent Arrears','Previous Complaints','Status','Submitted At','Updated At','SLA Deadline','Fraud Flag','Vulnerability Flag','Introducer','Handler','Solicitor'];
    const escape = v => v == null ? '' : `"${String(v).replace(/"/g,'""')}"`;
    const rows = result.rows.map(r => [
      r.reference, r.client_name, r.client_phone, r.client_email,
      r.client_address_line1, r.client_town, r.client_postcode,
      r.landlord_name, r.property_type, r.bedrooms,
      r.tenancy_start ? new Date(r.tenancy_start).toLocaleDateString('en-GB') : '',
      r.rent_arrears ? 'Yes' : 'No', r.previous_complaints ? 'Yes' : 'No',
      r.status,
      r.submitted_at ? new Date(r.submitted_at).toLocaleDateString('en-GB') : '',
      r.updated_at ? new Date(r.updated_at).toLocaleDateString('en-GB') : '',
      r.sla_deadline ? new Date(r.sla_deadline).toLocaleDateString('en-GB') : '',
      r.fraud_flag ? 'Yes' : 'No', r.vulnerability_flag ? 'Yes' : 'No',
      r.introducer, r.handler, r.solicitor,
    ].map(escape).join(','));

    const csv = [headers.map(escape).join(','), ...rows].join('\r\n');
    const date = new Date().toISOString().slice(0,10);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="cases_export_${date}.csv"`);
    res.send(csv);
  } catch (err) {
    logger.error('Export error', { error: err.message });
    res.status(500).send('Export failed');
  }
});

// GET /admin/cases/:id — individual case view
router.get('/:id', async (req, res) => {
  try {
    const caseId = parseInt(req.params.id);

    const [caseResult, docsResult, historyResult, notesResult, messagesResult, disrepairResult, fraudFlagsResult, triageResult, dispatchResult] = await Promise.all([
      db.query(`
        SELECT c.*, i.company_name as introducer_company, i.contact_name as introducer_contact, i.contact_email as introducer_email,
               u.full_name as handler_name, u.email as handler_email,
               sf.firm_name, sf.dispatch_mode, sf.contact_email as firm_email, sf.contact_name as firm_contact
        FROM cases c
        LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
        LEFT JOIN users u ON c.assigned_handler_id = u.user_id
        LEFT JOIN solicitor_firms sf ON c.firm_id = sf.firm_id
        WHERE c.case_id = $1
      `, [caseId]),
      db.query('SELECT * FROM case_documents WHERE case_id = $1 ORDER BY uploaded_at', [caseId]),
      db.query(`
        SELECT csh.*, u.full_name as changed_by_name
        FROM case_status_history csh
        LEFT JOIN users u ON csh.changed_by = u.user_id
        WHERE csh.case_id = $1 ORDER BY csh.changed_at
      `, [caseId]),
      db.query(`
        SELECT cn.*, u.full_name as author_name
        FROM case_notes cn
        LEFT JOIN users u ON cn.author_id = u.user_id
        WHERE cn.case_id = $1 ORDER BY cn.created_at
      `, [caseId]),
      db.query(`
        SELECT cm.*, u.full_name as sender_name, u.role as sender_role
        FROM case_messages cm
        LEFT JOIN users u ON cm.sender_id = u.user_id
        WHERE cm.case_id = $1 ORDER BY cm.created_at
      `, [caseId]),
      db.query('SELECT * FROM case_disrepair WHERE case_id = $1 ORDER BY room', [caseId]),
      db.query(`
        SELECT ff.flag_type, ff.raised_at, c.reference as matched_reference, c.client_name as matched_client_name
        FROM fraud_flags ff
        LEFT JOIN cases c ON ff.matched_case_id = c.case_id
        WHERE ff.case_id = $1 ORDER BY ff.raised_at
      `, [caseId]),
      db.query('SELECT * FROM triage_reports WHERE case_id = $1 ORDER BY report_id DESC LIMIT 1', [caseId]),
      db.query(`
        SELECT de.*, sf.firm_name, sf.contact_email
        FROM dispatch_events de
        LEFT JOIN solicitor_firms sf ON de.firm_id = sf.firm_id
        WHERE de.case_id = $1 ORDER BY de.dispatched_at DESC
      `, [caseId]),
    ]);

    const caseData = caseResult.rows[0];
    if (!caseData) return res.status(404).render('error', { message: 'Case not found.' });

    // Check pack completeness
    const requiredDocTypes = ['triage_report_pdf', 'claim_questionnaire', 'proof_of_identity', 'proof_of_address'];
    const uploadedTypes = docsResult.rows.map(d => d.document_type);
    const missingDocs = [];

    const hasTriage = triageResult.rows[0];
    if (!hasTriage || !hasTriage.docx_path) missingDocs.push('SEP Triage Report (DOCX)');
    if (!uploadedTypes.includes('claim_questionnaire')) missingDocs.push('Claim Questionnaire');
    if (!uploadedTypes.includes('proof_of_identity')) missingDocs.push('Proof of Identity');
    if (!uploadedTypes.includes('proof_of_address')) missingDocs.push('Proof of Address');
    if (!caseData.id_script_agreed) missingDocs.push('ID Script Confirmation');

    // Fetch all active firms for assignment dropdown
    const firmsResult = await db.query('SELECT firm_id, firm_name, auto_assign_london, dispatch_mode FROM solicitor_firms WHERE active = TRUE ORDER BY firm_name');

    // Log staff view
    if (req.session.role !== 'introducer') {
      await db.query(
        'INSERT INTO staff_activity_log (user_id, action, resource_type, resource_id, ip_address, user_agent) VALUES ($1, $2, $3, $4, $5, $6)',
        [req.session.userId, 'view', 'case', caseId, req.ip, req.headers['user-agent']]
      ).catch(() => {});
    }

    res.render('admin/case-detail', {
      caseData,
      documents: docsResult.rows,
      history: historyResult.rows,
      notes: notesResult.rows,
      messages: messagesResult.rows,
      disrepair: disrepairResult.rows,
      triage: triageResult.rows[0] || null,
      dispatches: dispatchResult.rows,
      fraudFlags: fraudFlagsResult.rows,
      missingDocs,
      packComplete: missingDocs.length === 0,
      firms: firmsResult.rows,
      user: { role: req.session.role, userId: req.session.userId, fullName: req.session.fullName },
    });
  } catch (err) {
    logger.error('Case detail error', { error: err.message, caseId: req.params.id });
    res.status(500).render('error', { message: 'Failed to load case.' });
  }
});

// POST /admin/cases/:id/status — change case status
router.post('/:id/status', async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { new_status, notes, rejection_reason } = req.body;
  const userId = req.session.userId;
  const role = req.session.role;

  const PERMITTED_TRANSITIONS = {
    submitted: ['awaiting_review', 'pending_fraud_review'],
    awaiting_review: ['accepted', 'rejected', 'more_info_required'],
    more_info_required: ['awaiting_review'],
    accepted: ['sent_to_triage', 'rejected'],
    sent_to_triage: ['survey_completed', 'awaiting_review'],
    survey_completed: ['sent_to_solicitor'],
    sent_to_solicitor: ['signed_up', 'rejected'],
    signed_up: ['paid', 'clawback'],
    clawback: ['paid', 'rejected'],
    pending_fraud_review: ['awaiting_review', 'rejected'],
  };

  const ROLE_RESTRICTIONS = {
    override: ['senior_handler', 'admin'],
  };

  try {
    const caseResult = await db.query('SELECT case_id, status, assigned_handler_id FROM cases WHERE case_id = $1', [caseId]);
    const c = caseResult.rows[0];
    if (!c) return res.status(404).json({ error: 'Case not found' });

    const allowed = PERMITTED_TRANSITIONS[c.status] || [];
    if (!allowed.includes(new_status)) {
      if (!ROLE_RESTRICTIONS.override.includes(role)) {
        return res.status(400).json({ error: `Cannot transition from ${c.status} to ${new_status}` });
      }
    }

    if (new_status === 'rejected' && !rejection_reason) {
      return res.status(400).json({ error: 'A rejection reason is required.' });
    }

    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      await client.query(
        'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes, rejection_reason) VALUES ($1, $2, $3, $4, $5, $6)',
        [caseId, c.status, new_status, userId, notes || null, rejection_reason || null]
      );

      await client.query(
        'UPDATE cases SET status = $1, updated_at = NOW() WHERE case_id = $2',
        [new_status, caseId]
      );

      // Recalculate SLA deadline
      await updateSlaDeadline(client, caseId, new_status);

      await client.query('COMMIT');

      await auditLogger.log({
        eventType: 'case_status_changed',
        caseId,
        userId,
        description: `Case status changed from ${c.status} to ${new_status}${rejection_reason ? '. Reason: ' + rejection_reason : ''}`,
        ipAddress: req.ip,
        metadata: { from_status: c.status, to_status: new_status, rejection_reason },
      });

      // Notifications
      await triggerStatusNotifications({ caseId, newStatus: new_status, rejectionReason: rejection_reason });

      res.json({ success: true, new_status });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    logger.error('Status change error', { error: err.message, caseId });
    res.status(500).json({ error: 'Failed to update case status.' });
  }
});

// POST /admin/cases/:id/assign-handler
router.post('/:id/assign-handler', async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { handler_id } = req.body;

  try {
    await db.query('UPDATE cases SET assigned_handler_id = $1, updated_at = NOW() WHERE case_id = $2', [handler_id, caseId]);

    await auditLogger.log({
      eventType: 'case_handler_assigned',
      caseId,
      userId: req.session.userId,
      description: `Case assigned to handler ID ${handler_id}`,
      ipAddress: req.ip,
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to assign handler.' });
  }
});

// POST /admin/cases/:id/assign-firm
router.post('/:id/assign-firm', async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { firm_id } = req.body;

  try {
    await db.query('UPDATE cases SET firm_id = $1, updated_at = NOW() WHERE case_id = $2', [firm_id, caseId]);

    await auditLogger.log({
      eventType: 'case_firm_assigned',
      caseId,
      userId: req.session.userId,
      description: `Solicitor firm ID ${firm_id} assigned to case`,
      ipAddress: req.ip,
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to assign firm.' });
  }
});

// POST /admin/cases/:id/id-script — confirm ID script agreed (admin step before dispatch)
router.post('/:id/id-script', async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { agreed } = req.body;

  try {
    await db.query('UPDATE cases SET id_script_agreed = $1, updated_at = NOW() WHERE case_id = $2', [!!agreed, caseId]);

    await auditLogger.log({
      eventType: agreed ? 'id_script_confirmed' : 'id_script_unconfirmed',
      caseId,
      userId: req.session.userId,
      description: agreed ? 'ID script confirmed by handler' : 'ID script confirmation removed',
      ipAddress: req.ip,
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update ID script status.' });
  }
});

// POST /admin/cases/:id/notes — add internal note
router.post('/:id/notes', async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { content } = req.body;

  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'Note content is required.' });
  }

  try {
    const result = await db.query(
      'INSERT INTO case_notes (case_id, author_id, content) VALUES ($1, $2, $3) RETURNING note_id, created_at',
      [caseId, req.session.userId, content.trim()]
    );

    await auditLogger.log({
      eventType: 'internal_note_added',
      caseId,
      userId: req.session.userId,
      description: 'Internal note added',
      ipAddress: req.ip,
    });

    res.json({ success: true, note_id: result.rows[0].note_id, created_at: result.rows[0].created_at });
  } catch (err) {
    res.status(500).json({ error: 'Failed to add note.' });
  }
});

// POST /admin/cases/:id/messages — send message to introducer
router.post('/:id/messages', async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { message_text } = req.body;

  if (!message_text || !message_text.trim()) {
    return res.status(400).json({ error: 'Message is required.' });
  }

  try {
    await db.query(
      'INSERT INTO case_messages (case_id, sender_id, message_text) VALUES ($1, $2, $3)',
      [caseId, req.session.userId, message_text.trim()]
    );

    const caseResult = await db.query(`
      SELECT c.reference, c.client_name, c.introducer_id,
             i.contact_email, i.contact_name
      FROM cases c JOIN introducers i ON c.introducer_id = i.introducer_id
      WHERE c.case_id = $1
    `, [caseId]);

    const c = caseResult.rows[0];

    // Create in-app notification for the introducer's portal user(s)
    const portalUsers = await db.query(
      'SELECT user_id FROM users WHERE introducer_id = $1 AND active = TRUE',
      [c.introducer_id]
    );
    for (const u of portalUsers.rows) {
      await db.query(
        'INSERT INTO notifications (user_id, case_id, type, message) VALUES ($1, $2, $3, $4)',
        [u.user_id, caseId, 'new_message', `New message on case ${c.reference} (${c.client_name})`]
      );
    }

    await emailService.sendMoreInfoRequestedToIntroducer({
      introducerEmail: c.contact_email,
      caseRef: c.reference,
      clientName: c.client_name,
      message: message_text,
      caseId,
    }).catch(e => logger.warn('Message email failed', { error: e.message }));

    res.json({ success: true });
  } catch (err) {
    logger.error('Send message error', { error: err.message, caseId });
    res.status(500).json({ error: 'Failed to send message.' });
  }
});

// POST /admin/cases/:id/flag-fraud
router.post('/:id/flag-fraud', requireMinRole('senior_handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { action } = req.body; // 'clear' or 'confirm'

  try {
    if (action === 'clear') {
      await db.query(
        `UPDATE fraud_flags SET reviewed_by = $1, reviewed_at = NOW(), outcome = 'false_positive'
         WHERE case_id = $2 AND outcome IS NULL`,
        [req.session.userId, caseId]
      );
      await db.query('UPDATE cases SET fraud_flag = FALSE, fraud_reviewed = TRUE, updated_at = NOW() WHERE case_id = $1', [caseId]);

      await auditLogger.log({
        eventType: 'fraud_flag_cleared',
        caseId,
        userId: req.session.userId,
        description: 'Fraud flag cleared — marked as false positive',
        ipAddress: req.ip,
      });

    } else if (action === 'confirm') {
      await db.query(
        `UPDATE fraud_flags SET reviewed_by = $1, reviewed_at = NOW(), outcome = 'confirmed_fraud'
         WHERE case_id = $2 AND outcome IS NULL`,
        [req.session.userId, caseId]
      );
      await db.query(
        `UPDATE cases SET fraud_flag = TRUE, fraud_reviewed = TRUE, status = 'rejected', updated_at = NOW() WHERE case_id = $1`,
        [caseId]
      );
      await db.query(
        'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) SELECT case_id, status, $1, $2, $3 FROM cases WHERE case_id = $4',
        ['rejected', req.session.userId, 'Fraud confirmed', caseId]
      );

      await auditLogger.log({
        eventType: 'fraud_flag_confirmed',
        caseId,
        userId: req.session.userId,
        description: 'Fraud confirmed — case rejected',
        ipAddress: req.ip,
      });
    } else {
      return res.status(400).json({ error: 'Invalid action.' });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update fraud flag.' });
  }
});

// POST /admin/cases/:id/edit-disrepair
router.post('/:id/edit-disrepair', requireMinRole('senior_handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  try {
    const { rooms } = req.body;
    if (!Array.isArray(rooms)) return res.status(400).json({ error: 'Invalid rooms data.' });
    await db.query('DELETE FROM case_disrepair WHERE case_id = $1', [caseId]);
    for (const r of rooms) {
      if (!r.room) continue;
      await db.query(
        'INSERT INTO case_disrepair (case_id, room, categories, notes) VALUES ($1, $2, $3, $4)',
        [caseId, r.room, JSON.stringify(r.categories || []), r.notes || null]
      );
    }
    await auditLogger.log({ eventType: 'disrepair_edited', caseId, userId: req.session.userId, ipAddress: req.ip });
    res.json({ success: true });
  } catch (err) {
    logger.error('Disrepair edit error', { error: err.message });
    res.status(500).json({ error: 'Failed to save disrepair.' });
  }
});

// GET /admin/cases/:id/triage/docx — download triage report Word doc
router.get('/:id/triage/docx', requireMinRole('handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  try {
    const result = await db.query(
      'SELECT docx_path FROM triage_reports WHERE case_id = $1 AND docx_path IS NOT NULL ORDER BY report_id DESC LIMIT 1',
      [caseId]
    );
    const triage = result.rows[0];
    if (!triage || !triage.docx_path) {
      return res.status(404).render('error', { message: 'Triage report not found.' });
    }
    const fs = require('fs');
    if (!fs.existsSync(triage.docx_path)) {
      return res.status(404).render('error', { message: 'Triage report file not found on disk.' });
    }
    const path = require('path');
    res.download(triage.docx_path, path.basename(triage.docx_path));
  } catch (err) {
    logger.error('Triage DOCX download error', { error: err.message, caseId });
    res.status(500).render('error', { message: 'Failed to download triage report.' });
  }
});

// POST /admin/cases/:id/reconvert-triage-pdf (admin/senior only)
router.post('/:id/reconvert-triage-pdf', requireMinRole('senior_handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);

  try {
    const triageResult = await db.query(
      'SELECT report_id, docx_path FROM triage_reports WHERE case_id = $1 ORDER BY report_id DESC LIMIT 1',
      [caseId]
    );

    const triage = triageResult.rows[0];
    if (!triage || !triage.docx_path) {
      return res.status(400).json({ error: 'No DOCX path found for this case.' });
    }

    const fs = require('fs');
    if (!fs.existsSync(triage.docx_path)) {
      return res.status(400).json({ error: 'DOCX file not found on disk.' });
    }

    const { convertDocxToPdf } = require('../services/docxToPdf');
    const pdfPath = await convertDocxToPdf(triage.docx_path);

    await db.query(
      `UPDATE triage_reports SET pdf_path = $1, conversion_status = 'complete', conversion_attempted_at = NOW(), conversion_error = NULL
       WHERE report_id = $2`,
      [pdfPath, triage.report_id]
    );

    await auditLogger.log({
      eventType: 'triage_pdf_reconverted',
      caseId,
      userId: req.session.userId,
      description: `Triage PDF manually reconverted for case ${caseId}`,
      ipAddress: req.ip,
    });

    res.json({ success: true, pdf_path: pdfPath });
  } catch (err) {
    logger.error('PDF reconversion failed', { error: err.message, caseId });
    res.status(500).json({ error: `PDF conversion failed: ${err.message}` });
  }
});

// Helpers
async function updateSlaDeadline(client, caseId, newStatus) {
  const SLA_DAYS = {
    submitted: parseInt(process.env.SLA_INITIAL_REVIEW_DAYS) || 2,
    awaiting_review: parseInt(process.env.SLA_RESPONSE_TO_INTRODUCER_DAYS) || 3,
    accepted: parseInt(process.env.SLA_TRIAGE_INSTRUCTION_DAYS) || 1,
    survey_completed: parseInt(process.env.SLA_DISPATCH_AFTER_REPORT_DAYS) || 2,
  };

  if (SLA_DAYS[newStatus]) {
    const days = SLA_DAYS[newStatus];
    // Add working days (approximate — full UK bank holiday support is in the SLA monitor job)
    await client.query(
      `UPDATE cases SET sla_deadline = NOW() + ($1 * interval '1 day') WHERE case_id = $2`,
      [days, caseId]
    );
  }
}

async function triggerStatusNotifications({ caseId, newStatus, rejectionReason }) {
  try {
    const result = await db.query(`
      SELECT c.reference, c.client_name,
             i.contact_email as introducer_email,
             u.email as handler_email, u.full_name as handler_name
      FROM cases c
      LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
      LEFT JOIN users u ON c.assigned_handler_id = u.user_id
      WHERE c.case_id = $1
    `, [caseId]);

    const c = result.rows[0];
    if (!c) return;

    if (newStatus === 'accepted' && c.introducer_email) {
      emailService.sendCaseAcceptedToIntroducer({
        introducerEmail: c.introducer_email,
        caseRef: c.reference,
        clientName: c.client_name,
      }).catch(e => logger.warn('Accepted email failed', { error: e.message }));
    }

    if (newStatus === 'rejected' && c.introducer_email) {
      emailService.sendCaseRejectedToIntroducer({
        introducerEmail: c.introducer_email,
        caseRef: c.reference,
        clientName: c.client_name,
        reason: rejectionReason || 'Case does not meet our current criteria.',
      }).catch(e => logger.warn('Rejected email failed', { error: e.message }));
    }
  } catch (err) {
    logger.warn('Status notification error', { error: err.message, caseId });
  }
}

// POST /admin/cases/:id/edit — admin edits case details
router.post('/:id/edit', requireMinRole('handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  try {
    const {
      client_name, client_address_line1, client_address_line2, client_town, client_county,
      client_postcode, client_phone, client_email, client_preferred_contact, vulnerability_notes,
      landlord_name, tenancy_start, property_type, bedrooms,
      rent_arrears, rent_arrears_notes, previous_complaints, first_complaint_date,
    } = req.body;

    await db.query(`
      UPDATE cases SET
        client_name=$1, client_address_line1=$2, client_address_line2=$3,
        client_town=$4, client_county=$5, client_postcode=$6,
        client_phone=$7, client_email=$8, client_preferred_contact=$9,
        vulnerability_notes=$10, landlord_name=$11, tenancy_start=$12,
        property_type=$13, bedrooms=$14,
        rent_arrears=$15, rent_arrears_notes=$16,
        previous_complaints=$17, first_complaint_date=$18,
        updated_at=NOW()
      WHERE case_id=$19
    `, [
      client_name, client_address_line1, client_address_line2 || null,
      client_town, client_county || null, client_postcode,
      client_phone || null, client_email || null, client_preferred_contact || null,
      vulnerability_notes || null, landlord_name, tenancy_start || null,
      property_type || null, bedrooms || null,
      rent_arrears === 'true' || rent_arrears === true,
      rent_arrears_notes || null,
      previous_complaints === 'true' || previous_complaints === true,
      first_complaint_date || null,
      caseId,
    ]);

    await auditLogger.log({ eventType: 'case_edited_by_staff', caseId, userId: req.session.userId, description: 'Case details edited by staff' });
    res.json({ success: true });
  } catch (err) {
    logger.error('Admin case edit error', { error: err.message });
    res.status(500).json({ error: 'Failed to save changes.' });
  }
});

// POST /admin/cases/:id/mark-cfa-sent
router.post('/:id/mark-cfa-sent', requireMinRole('handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  try {
    const check = await db.query('SELECT status FROM cases WHERE case_id = $1', [caseId]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Case not found.' });

    await db.query(
      'UPDATE cases SET cfa_sent_at = NOW(), cfa_sent_by = $1, status = CASE WHEN status = \'survey_completed\' THEN \'cfa_sent\' ELSE status END, updated_at = NOW() WHERE case_id = $2',
      [req.session.userId, caseId]
    );

    await db.query(
      'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) VALUES ($1, $2, $3, $4, $5)',
      [caseId, check.rows[0].status, 'cfa_sent', req.session.userId, 'CFA sent to client externally']
    );

    await auditLogger.log({ eventType: 'cfa_sent', caseId, userId: req.session.userId, description: 'CFA marked as sent to client' });
    res.json({ success: true });
  } catch (err) {
    logger.error('Mark CFA sent failed', { error: err.message, caseId });
    res.status(500).json({ error: 'Failed to update case.' });
  }
});

// POST /admin/cases/:id/mark-retained
router.post('/:id/mark-retained', requireMinRole('handler'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  try {
    const check = await db.query('SELECT status FROM cases WHERE case_id = $1', [caseId]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Case not found.' });

    await db.query(
      "UPDATE cases SET status = 'retained', updated_at = NOW() WHERE case_id = $1",
      [caseId]
    );

    await db.query(
      'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) VALUES ($1, $2, $3, $4, $5)',
      [caseId, check.rows[0].status, 'retained', req.session.userId, 'Case marked as retained — signed CFA on file']
    );

    await auditLogger.log({ eventType: 'case_retained', caseId, userId: req.session.userId, description: 'Case marked as retained' });
    res.json({ success: true });
  } catch (err) {
    logger.error('Mark retained failed', { error: err.message, caseId });
    res.status(500).json({ error: 'Failed to update case.' });
  }
});

// POST /admin/cases/:id/upload-document
router.post('/:id/upload-document', adminDocUpload.single('document'), async (req, res) => {
  const caseId = parseInt(req.params.id);
  try {
    const { document_type } = req.body;
    const ALLOWED_ADMIN_TYPES = ['proof_of_identity', 'proof_of_address', 'cfa', 'claim_questionnaire', 'ni_confirmation', 'id_script_confirmation', 'other'];
    if (!ALLOWED_ADMIN_TYPES.includes(document_type)) return res.status(400).json({ error: 'Invalid document type.' });
    if (!req.file) return res.status(400).json({ error: 'No file received.' });

    const caseResult = await db.query('SELECT reference FROM cases WHERE case_id = $1', [caseId]);
    if (!caseResult.rows[0]) return res.status(404).json({ error: 'Case not found.' });

    const caseRef = caseResult.rows[0].reference;
    const caseDir = path.join(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'), caseRef);
    fs.mkdirSync(caseDir, { recursive: true });
    const destPath = path.join(caseDir, req.file.filename);
    fs.renameSync(req.file.path, destPath);

    await db.query(
      `INSERT INTO case_documents (case_id, document_type, original_filename, stored_filename, file_path, file_size_bytes, mime_type, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [caseId, document_type, req.file.originalname, req.file.filename, destPath, req.file.size, req.file.mimetype, req.session.userId]
    );

    // If CFA uploaded, auto-update status to retained
    if (document_type === 'cfa') {
      const statusResult = await db.query('SELECT status FROM cases WHERE case_id = $1', [caseId]);
      const currentStatus = statusResult.rows[0]?.status;
      if (['survey_completed', 'cfa_sent'].includes(currentStatus)) {
        await db.query("UPDATE cases SET status = 'retained', updated_at = NOW() WHERE case_id = $1", [caseId]);
        await db.query(
          'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) VALUES ($1, $2, $3, $4, $5)',
          [caseId, currentStatus, 'retained', req.session.userId, 'Signed CFA received — case retained']
        );
      }
    }

    await auditLogger.log({ eventType: 'document_uploaded', caseId, userId: req.session.userId, description: `Admin uploaded: ${document_type} — ${req.file.originalname}` });
    res.json({ success: true });
  } catch (err) {
    logger.error('Admin document upload failed', { error: err.message });
    res.status(500).json({ error: 'Failed to upload document.' });
  }
});

module.exports = router;

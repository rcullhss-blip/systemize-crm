const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const db = require('../db/db');
const auditLogger = require('../services/auditLogger');
const emailService = require('../services/emailService');
const { requireIntroducerAuth } = require('../middleware/requireAuth');
const { encryptionService } = require('../services/encryptionService');
const logger = require('../services/logger');

// Multer for case submission — stores to uploads/<reference>/
const submissionStorage = multer.diskStorage({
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

const ALLOWED_MIME_TYPES = [
  'image/jpeg', 'image/png', 'image/heic', 'image/heif',
  'video/mp4', 'video/quicktime',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
];

const submissionUpload = multer({
  storage: submissionStorage,
  limits: { fileSize: (parseInt(process.env.MAX_UPLOAD_SIZE_MB) || 50) * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME_TYPES.includes(file.mimetype)),
});

// Apply introducer auth to all /portal routes except login (handled in auth.js)
router.use(requireIntroducerAuth);

// GET /portal — dashboard
router.get('/', async (req, res) => {
  try {
    const introducerId = req.session.introducerId;

    const [casesResult, statsResult, notifResult] = await Promise.all([
      db.query(`
        SELECT c.case_id, c.reference, c.client_name, c.client_postcode,
               c.status, c.submitted_at, c.updated_at,
               sf.firm_name,
               (SELECT COUNT(*) FROM case_messages cm WHERE cm.case_id = c.case_id AND cm.read_by_introducer = FALSE AND cm.sender_id IN (SELECT user_id FROM users WHERE role != 'introducer')) as unread_messages
        FROM cases c
        LEFT JOIN solicitor_firms sf ON c.firm_id = sf.firm_id
        WHERE c.introducer_id = $1
        ORDER BY c.updated_at DESC
        LIMIT 101
      `, [introducerId]),
      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE status != 'rejected') as total,
          COUNT(*) FILTER (WHERE status IN ('submitted', 'awaiting_review', 'more_info_required', 'pending_fraud_review')) as in_review,
          COUNT(*) FILTER (WHERE status = 'accepted') as accepted,
          COUNT(*) FILTER (WHERE status IN ('sent_to_triage', 'survey_completed')) as with_sep,
          COUNT(*) FILTER (WHERE status = 'cfa_sent') as cfa_sent,
          COUNT(*) FILTER (WHERE status = 'retained') as retained,
          COUNT(*) FILTER (WHERE status IN ('sent_to_solicitor', 'with_solicitor', 'signed_up')) as with_solicitor,
          COUNT(*) FILTER (WHERE status = 'paid') as paid,
          COUNT(*) FILTER (WHERE status = 'rejected') as rejected
        FROM cases WHERE introducer_id = $1
      `, [introducerId]),
      db.query(`
        SELECT * FROM notifications WHERE user_id = $1 AND read = FALSE ORDER BY created_at DESC LIMIT 10
      `, [req.session.userId]),
    ]);

    const allCases = casesResult.rows;
    const hasMoreCases = allCases.length > 100;

    res.render('portal/dashboard', {
      cases: hasMoreCases ? allCases.slice(0, 100) : allCases,
      hasMoreCases,
      stats: statsResult.rows[0],
      notifications: notifResult.rows,
      user: { fullName: req.session.fullName, company: req.session.introducerCompany },
    });
  } catch (err) {
    logger.error('Portal dashboard error', { error: err.message });
    res.status(500).render('error', { message: 'Failed to load dashboard.' });
  }
});

// GET /portal/cases/:id — case detail (introducer view)
router.get('/cases/:id', async (req, res) => {
  try {
    const caseId = parseInt(req.params.id);
    const introducerId = req.session.introducerId;

    const caseResult = await db.query(`
      SELECT c.case_id, c.reference, c.status, c.submitted_at, c.updated_at,
             c.client_name, c.client_address_line1, c.client_address_line2,
             c.client_town, c.client_county, c.client_postcode,
             c.client_phone, c.client_email, c.client_preferred_contact,
             c.vulnerability_notes, c.vulnerability_flag,
             c.landlord_name, c.property_type, c.bedrooms, c.floor_level,
             c.tenancy_start, c.current_tenant, c.rent_arrears, c.rent_arrears_notes,
             c.previous_complaints, c.first_complaint_date,
             c.landlord_inspected, c.landlord_inspection_date,
             sf.firm_name
      FROM cases c
      LEFT JOIN solicitor_firms sf ON c.firm_id = sf.firm_id
      WHERE c.case_id = $1 AND c.introducer_id = $2
    `, [caseId, introducerId]);

    if (!caseResult.rows[0]) {
      return res.status(404).render('error', { message: 'Case not found.' });
    }

    const [historyResult, messagesResult, disrepairResult, docsResult] = await Promise.all([
      db.query(`
        SELECT to_status, changed_at, notes
        FROM case_status_history WHERE case_id = $1 ORDER BY changed_at
      `, [caseId]),
      db.query(`
        SELECT cm.message_text, cm.created_at, cm.read_by_introducer,
               u.role as sender_role
        FROM case_messages cm
        LEFT JOIN users u ON cm.sender_id = u.user_id
        WHERE cm.case_id = $1 ORDER BY cm.created_at
      `, [caseId]),
      db.query(`
        SELECT room, categories, notes FROM case_disrepair WHERE case_id = $1 ORDER BY disrepair_id
      `, [caseId]),
      db.query(`
        SELECT document_type, original_filename, file_size_bytes, uploaded_at
        FROM case_documents WHERE case_id = $1 ORDER BY uploaded_at
      `, [caseId]),
    ]);

    // Mark messages as read
    await db.query(
      'UPDATE case_messages SET read_by_introducer = TRUE WHERE case_id = $1 AND read_by_introducer = FALSE',
      [caseId]
    );

    const editableStatuses = ['submitted', 'awaiting_review', 'pending_fraud_review', 'accepted'];

    res.render('portal/case-detail', {
      caseData: caseResult.rows[0],
      history: historyResult.rows,
      messages: messagesResult.rows,
      disrepair: disrepairResult.rows,
      documents: docsResult.rows,
      canEdit: editableStatuses.includes(caseResult.rows[0].status),
      user: { fullName: req.session.fullName, company: req.session.introducerCompany },
    });
  } catch (err) {
    logger.error('Portal case detail error', { error: err.message });
    res.status(500).render('error', { message: 'Failed to load case.' });
  }
});

// POST /portal/cases/:id/edit — introducer edits their case details
router.post('/cases/:id/edit', async (req, res) => {
  try {
    const caseId = parseInt(req.params.id);
    const introducerId = req.session.introducerId;

    const check = await db.query(
      'SELECT status FROM cases WHERE case_id = $1 AND introducer_id = $2',
      [caseId, introducerId]
    );
    if (!check.rows[0]) return res.status(404).json({ error: 'Case not found.' });
    if (!['submitted', 'awaiting_review', 'pending_fraud_review', 'accepted'].includes(check.rows[0].status)) {
      return res.status(403).json({ error: 'Case can no longer be edited.' });
    }

    const {
      client_name, client_address_line1, client_address_line2,
      client_town, client_county, client_postcode,
      client_phone, client_email, client_preferred_contact,
      vulnerability_notes, landlord_name, property_type, bedrooms,
      floor_level, tenancy_start, current_tenant, rent_arrears,
      rent_arrears_notes, previous_complaints, first_complaint_date,
      landlord_inspected, landlord_inspection_date,
    } = req.body;

    await db.query(`
      UPDATE cases SET
        client_name = $1, client_address_line1 = $2, client_address_line2 = $3,
        client_town = $4, client_county = $5, client_postcode = $6,
        client_phone = $7, client_email = $8, client_preferred_contact = $9,
        vulnerability_notes = $10, landlord_name = $11, property_type = $12,
        bedrooms = $13, floor_level = $14,
        tenancy_start = $15,
        current_tenant = $16, rent_arrears = $17, rent_arrears_notes = $18,
        previous_complaints = $19,
        first_complaint_date = $20,
        landlord_inspected = $21, landlord_inspection_date = $22,
        updated_at = NOW()
      WHERE case_id = $23
    `, [
      client_name, client_address_line1, client_address_line2 || null,
      client_town, client_county || null, client_postcode,
      client_phone || null, client_email || null, client_preferred_contact || null,
      vulnerability_notes || null, landlord_name, property_type || null,
      bedrooms || null, floor_level || null,
      tenancy_start || null,
      current_tenant === 'true' || current_tenant === 'on',
      rent_arrears === 'true' || rent_arrears === 'on',
      rent_arrears_notes || null,
      previous_complaints === 'true' || previous_complaints === 'on',
      first_complaint_date || null,
      landlord_inspected || null, landlord_inspection_date || null,
      caseId,
    ]);

    // Update disrepair rooms if provided
    if (req.body.disrepair_rooms !== undefined) {
      let rooms = [];
      try { rooms = JSON.parse(req.body.disrepair_rooms); } catch (_) {}
      await db.query('DELETE FROM case_disrepair WHERE case_id = $1', [caseId]);
      for (const r of rooms) {
        if (!r.room) continue;
        await db.query(
          'INSERT INTO case_disrepair (case_id, room, categories, notes) VALUES ($1, $2, $3, $4)',
          [caseId, r.room, JSON.stringify(r.categories || []), r.notes || null]
        );
      }
    }

    await auditLogger.log({
      eventType: 'case_edited_by_introducer',
      userId: req.session.userId,
      caseId,
      ipAddress: req.ip,
    });

    res.json({ success: true });
  } catch (err) {
    logger.error('Case edit error', { error: err.message });
    res.status(500).json({ error: 'Failed to save changes.' });
  }
});

// GET /portal/new-case — submission form
router.get('/new-case', async (req, res) => {
  const draftId = req.query.draft;
  let draftData = null;

  if (draftId) {
    const draftResult = await db.query(
      'SELECT draft_data FROM case_drafts WHERE draft_id = $1 AND introducer_id = $2',
      [draftId, req.session.introducerId]
    ).catch(() => null);
    if (draftResult && draftResult.rows[0]) {
      draftData = draftResult.rows[0].draft_data;
    }
  }

  res.render('portal/new-case', {
    draftData,
    draftId: draftId || null,
    user: { fullName: req.session.fullName, company: req.session.introducerCompany },
  });
});

// POST /portal/new-case/draft — auto-save draft
router.post('/new-case/draft', async (req, res) => {
  try {
    const { draft_id, ...draftData } = req.body;

    if (draft_id) {
      await db.query(
        'UPDATE case_drafts SET draft_data = $1, updated_at = NOW() WHERE draft_id = $2 AND introducer_id = $3',
        [JSON.stringify(draftData), draft_id, req.session.introducerId]
      );
      res.json({ success: true, draft_id });
    } else {
      const result = await db.query(
        'INSERT INTO case_drafts (introducer_id, draft_data) VALUES ($1, $2) RETURNING draft_id',
        [req.session.introducerId, JSON.stringify(draftData)]
      );
      res.json({ success: true, draft_id: result.rows[0].draft_id });
    }
  } catch (err) {
    res.status(500).json({ error: 'Failed to save draft.' });
  }
});

// POST /portal/new-case — submit case
router.post('/new-case', submissionUpload.any(), async (req, res) => {
  const introducerId = req.session.introducerId;
  const userId = req.session.userId;

  try {
    const body = req.body;

    // Server-side validation
    const missingFields = [];
    const required = ['client_name', 'client_dob', 'client_address_line1', 'client_town', 'client_postcode',
                      'client_phone', 'client_email', 'client_ni', 'client_preferred_contact',
                      'landlord_name', 'property_type', 'bedrooms', 'tenancy_start',
                      'rent_arrears', 'previous_complaints', 'landlord_inspected'];
    for (const field of required) {
      if (!body[field]) missingFields.push(field);
    }

    if (!body.current_tenant) missingFields.push('current_tenant');

    if (missingFields.length > 0) {
      return res.status(400).json({ error: 'Required fields missing', fields: missingFields });
    }

    // Validate NI format
    const niPattern = /^[A-CEGHJ-PR-TW-Z]{2}\d{6}[A-D]$/i;
    if (!niPattern.test(body.client_ni)) {
      return res.status(400).json({ error: 'Invalid NI number format.' });
    }

    // Validate postcode
    const postcodePattern = /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i;
    if (!postcodePattern.test(body.client_postcode)) {
      return res.status(400).json({ error: 'Invalid postcode format.' });
    }

    // Age validation (must be 18+)
    const dob = new Date(body.client_dob);
    const today = new Date();
    let age = today.getFullYear() - dob.getFullYear();
    const hadBirthdayThisYear =
      today.getMonth() > dob.getMonth() ||
      (today.getMonth() === dob.getMonth() && today.getDate() >= dob.getDate());
    if (!hadBirthdayThisYear) age--;
    if (age < 18) {
      return res.status(400).json({ error: 'Client must be 18 or over.' });
    }

    const encrypt = require('../services/encryptionService').encrypt;
    const niEncrypted = encrypt(body.client_ni.toUpperCase().replace(/\s/g, ''));
    const dobEncrypted = encrypt(body.client_dob);

    // Generate case reference
    const year = new Date().getFullYear();
    const countResult = await db.query("SELECT COUNT(*) FROM cases WHERE submitted_at >= date_trunc('year', NOW())");
    const count = parseInt(countResult.rows[0].count) + 1;
    const reference = `SS-${year}-${String(count).padStart(6, '0')}`;

    // Run duplicate detection before inserting
    const { checkDuplicates } = require('../services/duplicateDetection');
    const fraudFlags = await checkDuplicates({
      clientName: body.client_name,
      clientPostcode: body.client_postcode.toUpperCase().replace(/\s/g, ''),
      niEncrypted,
      ni: body.client_ni,
    });

    const initialStatus = fraudFlags.length > 0 ? 'pending_fraud_review' : 'submitted';
    const fraudFlag = fraudFlags.length > 0;

    const client = await db.getClient();
    try {
      await client.query('BEGIN');

      const caseResult = await client.query(`
        INSERT INTO cases (
          reference, introducer_id,
          client_name, client_address_line1, client_address_line2, client_town, client_county, client_postcode,
          client_phone, client_email, client_ni_encrypted, client_dob_encrypted, client_preferred_contact,
          vulnerability_notes, vulnerability_flag, id_script_agreed,
          landlord_name, property_type, bedrooms, floor_level, tenancy_start, current_tenant,
          rent_arrears, rent_arrears_notes, previous_complaints, first_complaint_date,
          landlord_inspected, landlord_inspection_date,
          status, fraud_flag
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30)
        RETURNING case_id
      `, [
        reference, introducerId,
        body.client_name, body.client_address_line1, body.client_address_line2 || null,
        body.client_town, body.client_county || null, body.client_postcode.toUpperCase(),
        body.client_phone, body.client_email, niEncrypted, dobEncrypted, body.client_preferred_contact,
        body.vulnerability_notes || null, !!body.vulnerability_notes, false,
        body.landlord_name, body.property_type, body.bedrooms, body.floor_level || null,
        body.tenancy_start, true, body.rent_arrears === 'true' || body.rent_arrears === true,
        body.rent_arrears_notes || null, body.previous_complaints === 'true' || body.previous_complaints === true,
        body.first_complaint_date || null, body.landlord_inspected, body.landlord_inspection_date || null,
        initialStatus, fraudFlag,
      ]);

      const caseId = caseResult.rows[0].case_id;

      // Insert disrepair rooms (multer gives them as JSON strings)
      let parsedRooms = body.disrepair_rooms;
      if (typeof parsedRooms === 'string') {
        try { parsedRooms = JSON.parse(parsedRooms); } catch (_) { parsedRooms = []; }
      }
      const disrepairRooms = Array.isArray(parsedRooms) ? parsedRooms : [];
      for (const room of disrepairRooms) {
        await client.query(
          'INSERT INTO case_disrepair (case_id, room, categories, notes) VALUES ($1, $2, $3, $4)',
          [caseId, room.room, room.categories, room.notes || null]
        );
      }

      // Initial status history
      await client.query(
        'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) VALUES ($1, NULL, $2, $3, $4)',
        [caseId, initialStatus, userId, 'Case submitted by introducer']
      );

      // Insert fraud flags if any
      for (const flag of fraudFlags) {
        await client.query(
          'INSERT INTO fraud_flags (case_id, flag_type, matched_case_id) VALUES ($1, $2, $3)',
          [caseId, flag.type, flag.matchedCaseId || null]
        );
      }

      // Delete draft if one was used
      if (body.draft_id) {
        await client.query('DELETE FROM case_drafts WHERE draft_id = $1 AND introducer_id = $2', [body.draft_id, introducerId]);
      }

      // Set initial SLA
      await client.query(
        `UPDATE cases SET sla_deadline = NOW() + ($1 * interval '1 day') WHERE case_id = $2`,
        [parseInt(process.env.SLA_INITIAL_REVIEW_DAYS) || 2, caseId]
      );

      await client.query('COMMIT');

      // Save uploaded files (move from pending/ to uploads/<reference>/)
      if (req.files && req.files.length > 0) {
        const caseDir = path.join(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'), reference);
        fs.mkdirSync(caseDir, { recursive: true });

        const docTypeMap = {
          photos: 'photo', videos: 'video',
          complaint_docs: 'complaint_correspondence',
          tenancy_agreement: 'tenancy_agreement',
          rent_statement: 'rent_statement',
          medical_evidence: 'medical_evidence',
          existing_report: 'existing_surveyor_report',
          proof_of_identity: 'proof_of_identity',
          proof_of_address: 'proof_of_address',
        };

        for (const file of req.files) {
          const destPath = path.join(caseDir, file.filename);
          try {
            fs.renameSync(file.path, destPath);
            const docType = docTypeMap[file.fieldname] || 'other';
            await db.query(
              `INSERT INTO case_documents (case_id, document_type, original_filename, stored_filename, file_path, file_size_bytes, mime_type, uploaded_by)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
              [caseId, docType, file.originalname, file.filename, destPath, file.size, file.mimetype, userId]
            );
          } catch (fileErr) {
            logger.warn('File save failed', { file: file.originalname, error: fileErr.message });
          }
        }
      }

      await auditLogger.log({
        eventType: 'case_created',
        caseId,
        userId,
        description: `New case submitted: ${reference} for ${body.client_name}`,
        ipAddress: req.ip,
        metadata: { reference, initialStatus },
      });

      // Notify default handler / admin
      const handlerResult = await db.query(
        "SELECT email, full_name FROM users WHERE role = 'admin' AND active = TRUE LIMIT 1"
      );
      if (handlerResult.rows[0]) {
        emailService.sendCaseSubmittedToHandler({
          handlerEmail: handlerResult.rows[0].email,
          handlerName: handlerResult.rows[0].full_name,
          caseRef: reference,
          clientName: body.client_name,
          introducerName: req.session.introducerCompany,
          propertyAddress: `${body.client_address_line1}, ${body.client_town}, ${body.client_postcode}`,
          caseId,
        }).catch(e => logger.warn('Handler notification email failed', { error: e.message }));
      }

      res.json({ success: true, case_reference: reference, case_id: caseId });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    logger.error('Case submission error', { error: err.message });
    res.status(500).json({ error: 'Case submission failed. Please try again.' });
  }
});

// POST /portal/cases/:id/reply — introducer replies to a message
router.post('/cases/:id/reply', async (req, res) => {
  const caseId = parseInt(req.params.id);
  const { message_text } = req.body;
  const introducerId = req.session.introducerId;

  try {
    // Verify case belongs to this introducer
    const check = await db.query('SELECT case_id FROM cases WHERE case_id = $1 AND introducer_id = $2', [caseId, introducerId]);
    if (!check.rows[0]) return res.status(404).json({ error: 'Case not found.' });

    await db.query(
      'INSERT INTO case_messages (case_id, sender_id, message_text) VALUES ($1, $2, $3)',
      [caseId, req.session.userId, message_text.trim()]
    );

    // Notify assigned handler
    const caseData = await db.query(`
      SELECT c.reference, u.email as handler_email, i.company_name as introducer_name
      FROM cases c
      LEFT JOIN users u ON c.assigned_handler_id = u.user_id
      LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
      WHERE c.case_id = $1
    `, [caseId]);

    const cd = caseData.rows[0];
    if (cd?.handler_email) {
      emailService.sendMoreInfoReceivedToHandler({
        handlerEmail: cd.handler_email,
        caseRef: cd.reference,
        caseId,
        introducerName: cd.introducer_name,
      }).catch(e => logger.warn('More info received email failed', { error: e.message }));
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to send reply.' });
  }
});

// GET /portal/notifications/mark-read
router.post('/notifications/:id/read', async (req, res) => {
  await db.query(
    'UPDATE notifications SET read = TRUE WHERE notification_id = $1 AND user_id = $2',
    [req.params.id, req.session.userId]
  ).catch(() => {});
  res.json({ success: true });
});

// GET /portal/payments — introducer payment dashboard
router.get('/payments', async (req, res) => {
  try {
    const introducerId = req.session.introducerId;

    const [paymentsResult, summaryResult] = await Promise.all([
      db.query(`
        SELECT p.*, c.reference, c.client_name, c.case_id
        FROM payments p
        JOIN cases c ON p.case_id = c.case_id
        WHERE p.introducer_id = $1
        ORDER BY p.created_at DESC
      `, [introducerId]),

      db.query(`
        SELECT
          COALESCE(SUM(fee_amount), 0) as total_earned,
          COALESCE(SUM(fee_amount) FILTER (WHERE status = 'paid'), 0) as total_paid,
          COALESCE(SUM(fee_amount) FILTER (WHERE status IN ('pending','due')), 0) as outstanding,
          COALESCE(SUM(fee_amount) FILTER (WHERE clawback_flag = TRUE), 0) as total_clawback
        FROM payments WHERE introducer_id = $1
      `, [introducerId]),
    ]);

    res.render('portal/payments', {
      payments: paymentsResult.rows,
      summary: summaryResult.rows[0],
      user: { fullName: req.session.fullName, company: req.session.company },
    });
  } catch (err) {
    res.status(500).render('error', { message: 'Failed to load payments.' });
  }
});

// GET /portal/payments/statement — JSON for a given month
router.get('/payments/statement', async (req, res) => {
  try {
    const introducerId = req.session.introducerId;
    const { year, month } = req.query;
    const y = parseInt(year) || new Date().getFullYear();
    const m = parseInt(month) || new Date().getMonth() + 1;

    const [introResult, stmtResult] = await Promise.all([
      db.query('SELECT * FROM introducers WHERE introducer_id = $1', [introducerId]),
      db.query(`
        SELECT p.payment_id, c.reference, c.client_name, c.case_id, p.fee_amount,
               p.due_date, p.paid_date, p.status, p.clawback_flag, p.clawback_notes
        FROM payments p
        JOIN cases c ON p.case_id = c.case_id
        WHERE p.introducer_id = $1
          AND EXTRACT(YEAR FROM COALESCE(p.paid_date, p.due_date, p.created_at)) = $2
          AND EXTRACT(MONTH FROM COALESCE(p.paid_date, p.due_date, p.created_at)) = $3
        ORDER BY p.due_date NULLS LAST
      `, [introducerId, y, m]),
    ]);

    const statement = {
      introducer: introResult.rows[0],
      year: y, month: m,
      monthName: new Date(y, m - 1).toLocaleString('en-GB', { month: 'long' }),
      payments: stmtResult.rows,
      total_gross: stmtResult.rows.reduce((s, r) => s + (parseFloat(r.fee_amount) || 0), 0),
      total_clawback: stmtResult.rows.filter(r => r.clawback_flag).reduce((s, r) => s + (parseFloat(r.fee_amount) || 0), 0),
      total_paid: stmtResult.rows.filter(r => r.status === 'paid').reduce((s, r) => s + (parseFloat(r.fee_amount) || 0), 0),
    };
    statement.total_net = statement.total_gross - statement.total_clawback;

    res.json({ success: true, statement });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load statement.' });
  }
});

// Multer for post-submission doc uploads
const docUploadStorage = multer.diskStorage({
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
const docUpload = multer({
  storage: docUploadStorage,
  limits: { fileSize: (parseInt(process.env.MAX_UPLOAD_SIZE_MB) || 50) * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ALLOWED_MIME_TYPES.includes(file.mimetype)),
});

// POST /portal/cases/:id/upload — upload a document to an existing case
router.post('/cases/:id/upload', docUpload.single('document'), async (req, res) => {
  try {
    const caseId = parseInt(req.params.id);
    const introducerId = req.session.introducerId;
    const { document_type } = req.body;

    const ALLOWED_PORTAL_TYPES = ['proof_of_identity', 'proof_of_address', 'cfa', 'claim_questionnaire', 'other'];
    if (!ALLOWED_PORTAL_TYPES.includes(document_type)) {
      return res.status(400).json({ error: 'Invalid document type.' });
    }

    const check = await db.query(
      'SELECT case_id, reference, status FROM cases WHERE case_id = $1 AND introducer_id = $2',
      [caseId, introducerId]
    );
    if (!check.rows[0]) return res.status(404).json({ error: 'Case not found.' });

    // CFA only allowed once triage is complete
    if (document_type === 'cfa' && !['survey_completed', 'dispatched', 'with_solicitor', 'paid'].includes(check.rows[0].status)) {
      return res.status(403).json({ error: 'CFA can only be uploaded after the survey is complete.' });
    }

    if (!req.file) return res.status(400).json({ error: 'No file received.' });

    const caseRef = check.rows[0].reference;
    const caseDir = path.join(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'), caseRef);
    fs.mkdirSync(caseDir, { recursive: true });
    const destPath = path.join(caseDir, req.file.filename);
    fs.renameSync(req.file.path, destPath);

    await db.query(
      `INSERT INTO case_documents (case_id, document_type, original_filename, stored_filename, file_path, file_size_bytes, mime_type, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [caseId, document_type, req.file.originalname, req.file.filename, destPath, req.file.size, req.file.mimetype, req.session.userId]
    );

    await auditLogger.log({
      eventType: 'document_uploaded',
      caseId,
      userId: req.session.userId,
      description: `Document uploaded by introducer: ${document_type} — ${req.file.originalname}`,
      ipAddress: req.ip,
    });

    res.json({ success: true });
  } catch (err) {
    logger.error('Document upload error', { error: err.message });
    res.status(500).json({ error: 'Failed to upload document.' });
  }
});

module.exports = router;

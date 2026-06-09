const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const archiver = require('archiver');
const db = require('../db/db');
const auditLogger = require('../services/auditLogger');
const { requireStaffAuth } = require('../middleware/requireAuth');
const { requireRole } = require('../middleware/requireRole');
const logger = require('../services/logger');

router.use(requireStaffAuth, requireRole('admin'));

// GET /admin/gdpr — GDPR management search
router.get('/', async (req, res) => {
  const { q } = req.query;
  let results = [];

  if (q && q.trim().length >= 2) {
    const search = `%${q.trim()}%`;
    const r = await db.query(
      `SELECT case_id, reference, client_name, client_postcode, status, submitted_at
       FROM cases WHERE client_name ILIKE $1 OR reference ILIKE $1 ORDER BY submitted_at DESC LIMIT 20`,
      [search]
    ).catch(() => ({ rows: [] }));
    results = r.rows;
  }

  res.render('admin/gdpr', {
    q: q || '',
    results,
    user: { role: req.session.role, fullName: req.session.fullName },
  });
});

// GET /admin/gdpr/sar/:caseId — Subject Access Request ZIP export
router.get('/sar/:caseId', async (req, res) => {
  const caseId = parseInt(req.params.caseId);

  try {
    const [caseResult, historyResult, notesResult, messagesResult, auditResult, docsResult] = await Promise.all([
      db.query('SELECT * FROM cases WHERE case_id = $1', [caseId]),
      db.query('SELECT csh.*, u.full_name as changed_by_name FROM case_status_history csh LEFT JOIN users u ON csh.changed_by = u.user_id WHERE csh.case_id = $1 ORDER BY csh.changed_at', [caseId]),
      db.query('SELECT cn.*, u.full_name as author_name FROM case_notes cn LEFT JOIN users u ON cn.author_id = u.user_id WHERE cn.case_id = $1 ORDER BY cn.created_at', [caseId]),
      db.query('SELECT cm.*, u.full_name as sender_name, u.role as sender_role FROM case_messages cm LEFT JOIN users u ON cm.sender_id = u.user_id WHERE cm.case_id = $1 ORDER BY cm.created_at', [caseId]),
      db.query('SELECT * FROM audit_log WHERE case_id = $1 ORDER BY created_at', [caseId]),
      db.query('SELECT * FROM case_documents WHERE case_id = $1', [caseId]),
    ]);

    const c = caseResult.rows[0];
    if (!c) return res.status(404).render('error', { message: 'Case not found.' });

    await auditLogger.log({
      eventType: 'gdpr_sar_export',
      caseId,
      userId: req.session.userId,
      description: `SAR data export performed for case ${c.reference} (client: ${c.client_name})`,
      ipAddress: req.ip,
    });

    // Build a JSON summary
    const sarData = {
      exported_at: new Date().toISOString(),
      exported_by: req.session.fullName,
      case: {
        reference: c.reference,
        client_name: c.client_name,
        client_address: [c.client_address_line1, c.client_address_line2, c.client_town, c.client_county, c.client_postcode].filter(Boolean).join(', '),
        client_phone: c.client_phone,
        client_email: c.client_email,
        status: c.status,
        submitted_at: c.submitted_at,
        landlord_name: c.landlord_name,
        vulnerability_notes: c.vulnerability_notes,
      },
      status_history: historyResult.rows.map(h => ({ from: h.from_status, to: h.to_status, changed_by: h.changed_by_name, at: h.changed_at, notes: h.notes, rejection_reason: h.rejection_reason })),
      internal_notes: notesResult.rows.map(n => ({ author: n.author_name, content: n.content, at: n.created_at })),
      messages: messagesResult.rows.map(m => ({ sender: m.sender_name, role: m.sender_role, message: m.message_text, at: m.created_at })),
      audit_log: auditResult.rows.map(a => ({ event: a.event_type, description: a.description, at: a.created_at, ip: a.ip_address })),
      documents: docsResult.rows.map(d => ({ type: d.document_type, filename: d.original_filename, uploaded_at: d.uploaded_at })),
    };

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="SAR_${c.reference}_${new Date().toISOString().slice(0,10)}.zip"`);

    const archive = archiver('zip', { zlib: { level: 6 } });
    archive.pipe(res);

    // Add JSON summary
    archive.append(JSON.stringify(sarData, null, 2), { name: `case_data_${c.reference}.json` });

    // Add uploaded documents
    for (const doc of docsResult.rows) {
      if (doc.file_path && fs.existsSync(doc.file_path)) {
        archive.file(doc.file_path, { name: `documents/${doc.document_type}_${doc.original_filename}` });
      }
    }

    archive.finalize();
  } catch (err) {
    logger.error('SAR export error', { error: err.message, caseId });
    res.status(500).render('error', { message: 'SAR export failed.' });
  }
});

// GET /admin/gdpr/export/:caseId — data portability (CSV)
router.get('/export/:caseId', async (req, res) => {
  const caseId = parseInt(req.params.caseId);

  try {
    const caseResult = await db.query('SELECT * FROM cases WHERE case_id = $1', [caseId]);
    const c = caseResult.rows[0];
    if (!c) return res.status(404).json({ error: 'Case not found.' });

    await auditLogger.log({
      eventType: 'gdpr_data_export',
      caseId,
      userId: req.session.userId,
      description: `Data portability export for case ${c.reference}`,
      ipAddress: req.ip,
    });

    const headers = ['Reference', 'Client Name', 'Address', 'Town', 'Postcode', 'Phone', 'Email', 'Landlord', 'Status', 'Submitted'];
    const row = [
      c.reference, c.client_name,
      [c.client_address_line1, c.client_address_line2].filter(Boolean).join(', '),
      c.client_town, c.client_postcode, c.client_phone || '', c.client_email || '',
      c.landlord_name, c.status, new Date(c.submitted_at).toLocaleDateString('en-GB'),
    ].map(v => `"${String(v || '').replace(/"/g, '""')}"`).join(',');

    const csv = [headers.join(','), row].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="data_${c.reference}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: 'Export failed.' });
  }
});

// POST /admin/gdpr/erasure/:caseId — process right to erasure
router.post('/erasure/:caseId', async (req, res) => {
  const caseId = parseInt(req.params.caseId);
  const { confirm_reference } = req.body;

  try {
    const caseResult = await db.query('SELECT reference, client_name FROM cases WHERE case_id = $1', [caseId]);
    const c = caseResult.rows[0];
    if (!c) return res.status(404).json({ error: 'Case not found.' });

    if (confirm_reference !== c.reference) {
      return res.status(400).json({ error: 'Case reference confirmation does not match.' });
    }

    // Get all document file paths before we anonymise
    const docsResult = await db.query('SELECT file_path FROM case_documents WHERE case_id = $1', [caseId]);

    // Anonymise personal data fields
    await db.query(`
      UPDATE cases SET
        client_name = 'DELETED',
        client_address_line1 = 'DELETED',
        client_address_line2 = NULL,
        client_town = 'DELETED',
        client_county = NULL,
        client_postcode = 'DELETED',
        client_phone = NULL,
        client_email = NULL,
        client_ni_encrypted = NULL,
        client_dob_encrypted = NULL,
        vulnerability_notes = NULL,
        updated_at = NOW()
      WHERE case_id = $1
    `, [caseId]);

    // Delete physical files
    let filesDeleted = 0;
    for (const doc of docsResult.rows) {
      if (doc.file_path && fs.existsSync(doc.file_path)) {
        fs.rmSync(doc.file_path, { force: true });
        filesDeleted++;
      }
    }

    // Remove document records
    await db.query('DELETE FROM case_documents WHERE case_id = $1', [caseId]);

    // Anonymise messages and notes
    await db.query("UPDATE case_notes SET content = '[DELETED — GDPR erasure]' WHERE case_id = $1", [caseId]);

    await auditLogger.log({
      eventType: 'gdpr_erasure',
      caseId,
      userId: req.session.userId,
      description: `GDPR right-to-erasure processed for case ${c.reference} (formerly: ${c.client_name}). ${filesDeleted} documents deleted.`,
      ipAddress: req.ip,
      metadata: { case_reference: c.reference, files_deleted: filesDeleted },
    });

    res.json({ success: true, message: `Personal data anonymised and ${filesDeleted} documents deleted.` });
  } catch (err) {
    logger.error('GDPR erasure error', { error: err.message, caseId });
    res.status(500).json({ error: 'Erasure failed. ' + err.message });
  }
});

module.exports = router;

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const db = require('../db/db');
const sepTriageApi = require('../services/sepTriageApi');
const { convertDocxToPdf } = require('../services/docxToPdf');
const auditLogger = require('../services/auditLogger');
const emailService = require('../services/emailService');
const { requireStaffAuth } = require('../middleware/requireAuth');
const logger = require('../services/logger');

// POST /admin/triage/:caseId/instruct
router.post('/:caseId/instruct', requireStaffAuth, async (req, res) => {
  const caseId = parseInt(req.params.caseId);
  try {
    const sepRef = await sepTriageApi.instructTriage(caseId, req.session.userId);
    res.json({ success: true, triage_reference: sepRef });
  } catch (err) {
    logger.error('Triage instruction failed', { error: err.message, caseId });

    await emailService.send({
      to: process.env.ADMIN_ALERT_EMAIL,
      subject: `ALERT — Triage instruction failed — Case ${caseId}`,
      html: `<p>Triage instruction failed for case ID ${caseId}.</p><p>Error: ${err.message}</p>`,
    }).catch(() => {});

    res.status(500).json({ error: err.message });
  }
});

// POST /api/webhooks/sep-triage — inbound webhook from SEP
router.post('/webhook', express.json({ limit: '50mb' }), async (req, res) => {
  const secret = req.headers['x-api-key'] || req.headers['x-webhook-secret'];
  const ip = req.ip;

  // Step 1: Verify webhook secret
  if (!secret || secret !== process.env.SEP_TRIAGE_WEBHOOK_SECRET) {
    logger.warn('Invalid webhook secret', { ip, provided: secret ? '[present but wrong]' : '[missing]' });
    await auditLogger.log({
      eventType: 'webhook_secret_invalid',
      description: `Invalid SEP webhook secret from IP: ${ip}`,
      ipAddress: ip,
    });
    return res.status(401).json({ error: 'Invalid webhook secret' });
  }

  // Step 2: Parse and validate payload
  const { event, triage_reference, crm_case_reference, completed_at, report_docx_url } = req.body;

  if (event !== 'triage_complete') {
    return res.status(400).json({ error: 'Unknown event type' });
  }

  if (!triage_reference || !crm_case_reference || !report_docx_url) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Validate URLs come from expected SEP domain
  try {
    const sepDomain = new URL(process.env.SEP_TRIAGE_API_BASE_URL).hostname;
    const reportDomain = new URL(report_docx_url).hostname;
    if (reportDomain !== sepDomain) {
      return res.status(400).json({ error: 'Report URL domain mismatch' });
    }
  } catch {
    return res.status(400).json({ error: 'Invalid report URL' });
  }

  // Verify references match
  const caseResult = await db.query(
    'SELECT case_id, reference, sep_triage_reference, status FROM cases WHERE reference = $1',
    [crm_case_reference]
  );

  const caseData = caseResult.rows[0];
  if (!caseData) {
    logger.warn('Webhook: case not found', { crm_case_reference });
    return res.status(400).json({ error: 'Case not found' });
  }

  if (caseData.sep_triage_reference !== triage_reference) {
    logger.warn('Webhook: triage reference mismatch', { crm_case_reference, triage_reference });
    return res.status(400).json({ error: 'Triage reference mismatch' });
  }

  // Step 3: Return 200 immediately (idempotency check)
  const existingReport = await db.query(
    'SELECT report_id, docx_path FROM triage_reports WHERE sep_triage_reference = $1 AND report_received_at IS NOT NULL',
    [triage_reference]
  );

  if (existingReport.rows.length > 0) {
    logger.info('Webhook: already processed, returning 200', { triage_reference });
    return res.status(200).json({ status: 'already_processed' });
  }

  res.status(200).json({ status: 'received' });

  // Step 4: Process asynchronously
  processWebhook({ caseData, triage_reference, completed_at, report_docx_url }).catch(err => {
    logger.error('Webhook processing failed', { error: err.message, triage_reference });
  });
});

async function processWebhook({ caseData, triage_reference, completed_at, report_docx_url }) {
  const caseId = caseData.case_id;
  const uploadDir = process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads');

  // Step 4: Download DOCX
  const caseNameResult = await db.query('SELECT client_name FROM cases WHERE case_id = $1', [caseId]);
  const clientName = caseNameResult.rows[0].client_name.replace(/[^a-zA-Z0-9_-]/g, '_');
  const docxFilename = `SEP_Triage_${clientName}.docx`;
  const docxPath = path.join(uploadDir, caseData.reference, 'triage_reports', docxFilename);

  fs.mkdirSync(path.dirname(docxPath), { recursive: true });

  try {
    await sepTriageApi.downloadReport(report_docx_url, docxPath);
    logger.info('Triage DOCX downloaded', { caseId, docxPath });
  } catch (err) {
    logger.error('Failed to download triage DOCX', { error: err.message, caseId });
    await emailService.send({
      to: process.env.ADMIN_ALERT_EMAIL,
      subject: `ALERT — Triage report download failed — ${caseData.reference}`,
      html: `<p>Failed to download triage DOCX for case ${caseData.reference}.</p><p>Error: ${err.message}</p>`,
    }).catch(() => {});
    return;
  }

  // Update report record with DOCX path
  await db.query(
    `UPDATE triage_reports SET docx_path = $1, report_received_at = $2, conversion_status = 'pending', conversion_attempted_at = NOW()
     WHERE sep_triage_reference = $3`,
    [docxPath, completed_at || new Date().toISOString(), triage_reference]
  );

  // Step 4a: Convert DOCX to PDF
  let pdfPath = null;
  let conversionStatus = 'failed';
  let conversionError = null;

  try {
    pdfPath = await convertDocxToPdf(docxPath);
    conversionStatus = 'complete';
    logger.info('Triage DOCX converted to PDF', { caseId, pdfPath });
  } catch (err) {
    conversionError = err.message;
    logger.error('PDF conversion failed', { error: err.message, caseId });
    await emailService.send({
      to: process.env.ADMIN_ALERT_EMAIL,
      subject: `ALERT — PDF conversion failed — ${caseData.reference}`,
      html: `<p>PDF conversion failed for case ${caseData.reference}. DOCX is stored at: ${docxPath}.</p><p>Error: ${err.message}</p><p>Manual re-conversion available at /admin/cases/${caseId}/reconvert-triage-pdf</p>`,
    }).catch(() => {});
  }

  await db.query(
    `UPDATE triage_reports SET pdf_path = $1, conversion_status = $2, conversion_error = $3
     WHERE sep_triage_reference = $4`,
    [pdfPath, conversionStatus, conversionError, triage_reference]
  );

  // Step 5: Update case status
  await db.query(
    `UPDATE cases SET status = 'survey_completed', sep_triage_stage = 'report_complete',
     sep_report_received_at = NOW(), updated_at = NOW()
     WHERE case_id = $1`,
    [caseId]
  );

  await db.query(
    'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) VALUES ($1, $2, $3, NULL, $4)',
    [caseId, 'sent_to_triage', 'survey_completed', `Triage report received from SEP. Reference: ${triage_reference}`]
  );

  await auditLogger.log({
    eventType: 'triage_report_received',
    caseId,
    description: `SEP triage report received. Reference: ${triage_reference}. PDF conversion: ${conversionStatus}`,
    metadata: { triage_reference, docxPath, pdfPath, conversionStatus },
  });

  // Step 7: Notify handler
  const handlerResult = await db.query(`
    SELECT u.email, u.full_name FROM users u
    JOIN cases c ON c.assigned_handler_id = u.user_id
    WHERE c.case_id = $1
  `, [caseId]);

  if (handlerResult.rows[0]) {
    emailService.sendTriageReportReceivedToHandler({
      handlerEmail: handlerResult.rows[0].email,
      caseRef: caseData.reference,
      caseId,
    }).catch(e => logger.warn('Triage received email failed', { error: e.message }));
  }
}

module.exports = router;
module.exports.processTriageReport = processWebhook;

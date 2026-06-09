const crypto = require('crypto');
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('../db/db');
const { buildPack, checkPackCompleteness } = require('./packBuilder');
const { decryptFirmKey } = require('./encryptionService');
const emailService = require('./emailService');
const auditLogger = require('./auditLogger');
const logger = require('./logger');

const LONDON_PREFIXES = ['E', 'EC', 'N', 'NW', 'SE', 'SW', 'W', 'WC', 'IG', 'EN', 'HA', 'UB', 'TW', 'KT', 'SM', 'CR', 'BR', 'DA'];

function isLondonPostcode(postcode) {
  const clean = postcode.toUpperCase().replace(/\s/g, '');
  return LONDON_PREFIXES.some(prefix => clean.startsWith(prefix));
}

async function resolveFirm(caseId) {
  const result = await db.query(`
    SELECT c.firm_id, c.client_postcode, sf.firm_name, sf.dispatch_mode, sf.contact_email, sf.contact_name,
           sf.api_endpoint, sf.api_key_encrypted, sf.link_expiry_days
    FROM cases c
    LEFT JOIN solicitor_firms sf ON c.firm_id = sf.firm_id
    WHERE c.case_id = $1
  `, [caseId]);

  const c = result.rows[0];
  if (!c) throw new Error('Case not found');

  if (c.firm_id) return c;

  // Auto-assign London
  if (isLondonPostcode(c.client_postcode)) {
    const londonFirm = await db.query(
      'SELECT * FROM solicitor_firms WHERE auto_assign_london = TRUE AND active = TRUE LIMIT 1'
    );
    if (londonFirm.rows[0]) {
      await db.query('UPDATE cases SET firm_id = $1 WHERE case_id = $2', [londonFirm.rows[0].firm_id, caseId]);
      return { ...c, ...londonFirm.rows[0] };
    }
  }

  throw new Error('No solicitor firm assigned to this case. Please assign a firm before dispatching.');
}

async function dispatch(caseId, userId) {
  const completeness = await checkPackCompleteness(caseId);
  if (!completeness.complete) {
    throw new Error(`Cannot dispatch — pack incomplete. Missing: ${completeness.missing.join(', ')}`);
  }

  const firm = await resolveFirm(caseId);

  if (firm.dispatch_mode === 'api_push') {
    return dispatchApiPush(caseId, firm, userId);
  }
  return dispatchSecureLink(caseId, firm, userId);
}

async function dispatchSecureLink(caseId, firm, userId) {
  const { zipPath, zipName } = await buildPack(caseId);

  const token = crypto.randomBytes(48).toString('hex');
  const expiryDays = firm.link_expiry_days || parseInt(process.env.PACK_DEFAULT_EXPIRY_DAYS) || 7;
  const expiresAt = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000);

  const caseResult = await db.query(`
    SELECT c.reference, c.client_name, c.client_address_line1, c.client_town, c.client_postcode,
           u.full_name as handler_name, u.email as handler_email
    FROM cases c
    LEFT JOIN users u ON c.assigned_handler_id = u.user_id
    WHERE c.case_id = $1
  `, [caseId]);

  const c = caseResult.rows[0];

  const dispatchResult = await db.query(
    `INSERT INTO dispatch_events (case_id, firm_id, dispatch_mode, pack_token, pack_file_path, pack_expires_at, dispatched_by, status)
     VALUES ($1, $2, 'secure_link', $3, $4, $5, $6, 'sent')
     RETURNING dispatch_id`,
    [caseId, firm.firm_id, token, zipPath, expiresAt, userId]
  );

  await db.query(
    `UPDATE cases SET status = 'sent_to_solicitor', updated_at = NOW() WHERE case_id = $1`,
    [caseId]
  );

  await db.query(
    'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) VALUES ($1, $2, $3, $4, $5)',
    [caseId, 'retained', 'sent_to_solicitor', userId, `Pack dispatched to ${firm.firm_name} via secure link`]
  );

  // Auto-create payment record using introducer's fee_per_case
  await createDispatchPayment(caseId, userId);

  await auditLogger.log({
    eventType: 'case_pack_dispatched',
    caseId,
    userId,
    description: `Case pack dispatched to ${firm.firm_name} via secure link`,
    metadata: { firm_id: firm.firm_id, dispatch_id: dispatchResult.rows[0].dispatch_id, expires_at: expiresAt },
  });

  const expiryDateStr = expiresAt.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });

  await emailService.sendDispatchedToSolicitor({
    firmEmail: firm.contact_email,
    firmName: firm.firm_name,
    caseRef: c.reference,
    clientName: c.client_name,
    propertyAddress: `${c.client_address_line1}, ${c.client_town}, ${c.client_postcode}`,
    packToken: token,
    expiryDate: expiryDateStr,
    handlerName: c.handler_name || 'Systemize Solutions',
    handlerEmail: c.handler_email || process.env.EMAIL_FROM_ADDRESS,
  });

  return { dispatch_id: dispatchResult.rows[0].dispatch_id, token, expires_at: expiresAt };
}

async function dispatchApiPush(caseId, firm, userId) {
  const apiKey = decryptFirmKey(firm.api_key_encrypted);

  const caseResult = await db.query(`
    SELECT c.*, i.contact_name as introducer_contact
    FROM cases c
    LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
    WHERE c.case_id = $1
  `, [caseId]);

  const c = caseResult.rows[0];

  const docsResult = await db.query(
    "SELECT document_type, file_path, original_filename FROM case_documents WHERE case_id = $1",
    [caseId]
  );

  const triageResult = await db.query(
    'SELECT docx_path, pdf_path FROM triage_reports WHERE case_id = $1 ORDER BY report_id DESC LIMIT 1',
    [caseId]
  );

  const triage = triageResult.rows[0];
  const documents = [];

  if (triage.pdf_path && fs.existsSync(triage.pdf_path)) {
    documents.push({
      document_type: 'triage_report_pdf',
      filename: path.basename(triage.pdf_path),
      data: fs.readFileSync(triage.pdf_path).toString('base64'),
    });
  }

  if (triage.docx_path && fs.existsSync(triage.docx_path)) {
    documents.push({
      document_type: 'triage_report_docx',
      filename: path.basename(triage.docx_path),
      data: fs.readFileSync(triage.docx_path).toString('base64'),
    });
  }

  for (const doc of docsResult.rows) {
    if (['claim_questionnaire', 'proof_of_identity', 'proof_of_address'].includes(doc.document_type)) {
      if (fs.existsSync(doc.file_path)) {
        documents.push({
          document_type: doc.document_type,
          filename: doc.original_filename,
          data: fs.readFileSync(doc.file_path).toString('base64'),
        });
      }
    }
  }

  const payload = JSON.stringify({
    source: 'Systemize Solutions CRM',
    case_reference: c.reference,
    client: {
      full_name: c.client_name,
      address: `${c.client_address_line1}${c.client_address_line2 ? ', ' + c.client_address_line2 : ''}, ${c.client_town}, ${c.client_postcode}`,
      phone: c.client_phone,
      email: c.client_email,
      vulnerability_notes: c.vulnerability_notes || '',
    },
    documents,
  });

  const dispatchResult = await db.query(
    `INSERT INTO dispatch_events (case_id, firm_id, dispatch_mode, dispatched_by, status)
     VALUES ($1, $2, 'api_push', $3, 'sent')
     RETURNING dispatch_id`,
    [caseId, firm.firm_id, userId]
  );

  const dispatchId = dispatchResult.rows[0].dispatch_id;

  let responseCode, error;
  try {
    const url = new URL(firm.api_endpoint);
    const options = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname,
      method: 'POST',
      protocol: url.protocol,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'Authorization': `Bearer ${apiKey}`,
      },
    };

    const lib = url.protocol === 'https:' ? https : http;
    const response = await new Promise((resolve, reject) => {
      const req = lib.request(options, (res) => {
        let data = '';
        res.on('data', d => { data += d; });
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
      });
      req.on('error', reject);
      req.setTimeout(60000, () => req.destroy(new Error('API push timed out')));
      req.write(payload);
      req.end();
    });

    responseCode = response.status;

    if (responseCode >= 200 && responseCode < 300) {
      await db.query(
        `UPDATE dispatch_events SET api_response_code = $1, status = 'sent' WHERE dispatch_id = $2`,
        [responseCode, dispatchId]
      );
      await db.query(`UPDATE cases SET status = 'sent_to_solicitor', updated_at = NOW() WHERE case_id = $1`, [caseId]);
    } else {
      throw new Error(`API returned ${responseCode}`);
    }
  } catch (err) {
    error = err.message;
    await db.query(
      `UPDATE dispatch_events SET status = 'failed', last_error = $1, retry_count = retry_count + 1,
       api_response_code = $2 WHERE dispatch_id = $3`,
      [error, responseCode || null, dispatchId]
    );

    const retryResult = await db.query('SELECT retry_count FROM dispatch_events WHERE dispatch_id = $1', [dispatchId]);
    if (retryResult.rows[0].retry_count >= 3) {
      await emailService.send({
        to: process.env.ADMIN_ALERT_EMAIL,
        subject: `ALERT — Dispatch failed — Case ${caseId}`,
        html: `<p>API push dispatch failed 3 times for case ID ${caseId}.</p><p>Last error: ${error}</p>`,
      }).catch(() => {});
    } else {
      // Schedule retry in 30 minutes
      await db.query(
        `INSERT INTO webhook_retries (event_type, case_id, payload, endpoint_url, next_retry_at)
         VALUES ('solicitor_dispatch', $1, $2, $3, NOW() + interval '30 minutes')`,
        [caseId, JSON.stringify({ dispatch_id: dispatchId }), firm.api_endpoint]
      );
    }

    throw new Error(`API push failed: ${error}`);
  }

  await auditLogger.log({
    eventType: 'case_pack_dispatched',
    caseId,
    userId,
    description: `Case pack dispatched to ${firm.firm_name} via API push`,
    metadata: { firm_id: firm.firm_id, dispatch_id: dispatchId, response_code: responseCode },
  });

  await createDispatchPayment(caseId, userId);

  return { dispatch_id: dispatchId };
}

async function createDispatchPayment(caseId, createdBy) {
  try {
    const result = await db.query(`
      SELECT c.introducer_id, c.reference, i.fee_per_case, i.payment_terms_days
      FROM cases c
      JOIN introducers i ON c.introducer_id = i.introducer_id
      WHERE c.case_id = $1
    `, [caseId]);

    const row = result.rows[0];
    if (!row) return;

    // Check if payment already exists for this case
    const existing = await db.query('SELECT 1 FROM payments WHERE case_id = $1', [caseId]);
    if (existing.rows.length > 0) return;

    const feeAmount = row.fee_per_case || null;
    const termsDays = row.payment_terms_days || 30;
    const dueDate = new Date(Date.now() + termsDays * 24 * 60 * 60 * 1000);

    await db.query(
      `INSERT INTO payments (case_id, introducer_id, fee_amount, due_date, status, created_by)
       VALUES ($1, $2, $3, $4, 'pending', $5)`,
      [caseId, row.introducer_id, feeAmount, dueDate.toISOString().slice(0, 10), createdBy]
    );

    logger.info('Payment record created on dispatch', { caseId, feeAmount, dueDate });
  } catch (err) {
    logger.error('Failed to create dispatch payment', { error: err.message, caseId });
  }
}

module.exports = { dispatch, resolveFirm, isLondonPostcode, createDispatchPayment };

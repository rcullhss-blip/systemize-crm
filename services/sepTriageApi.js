const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const db = require('../db/db');
const logger = require('./logger');
const emailService = require('./emailService');
const auditLogger = require('./auditLogger');

const SEP_BASE_URL = process.env.SEP_TRIAGE_API_BASE_URL;
const SEP_API_KEY = process.env.SEP_TRIAGE_API_KEY;
const REQUEST_TIMEOUT = 60000;

async function httpRequest(options, body = null) {
  return new Promise((resolve, reject) => {
    const lib = options.protocol === 'http:' ? http : https;
    const req = lib.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, body: JSON.parse(data), headers: res.headers });
        } catch {
          resolve({ status: res.statusCode, body: data, headers: res.headers });
        }
      });
    });

    req.on('error', reject);
    req.setTimeout(REQUEST_TIMEOUT, () => {
      req.destroy(new Error('Request timed out'));
    });

    if (body) req.write(body);
    req.end();
  });
}

async function instructTriage(caseId, userId) {
  const caseResult = await db.query(`
    SELECT c.*, i.contact_name as introducer_contact
    FROM cases c
    LEFT JOIN introducers i ON c.introducer_id = i.introducer_id
    WHERE c.case_id = $1
  `, [caseId]);

  const c = caseResult.rows[0];
  if (!c) throw new Error('Case not found');
  if (c.status !== 'accepted') throw new Error('Case must be in Accepted status to instruct triage');
  if (c.sep_triage_reference) throw new Error('Triage already instructed for this case');

  // Get photos
  const photosResult = await db.query(
    "SELECT file_path, stored_filename, original_filename FROM case_documents WHERE case_id = $1 AND document_type = 'photo'",
    [caseId]
  );

  if (photosResult.rows.length < 3) {
    throw new Error(`At least 3 photographs are required. Currently have ${photosResult.rows.length}.`);
  }

  // Encode photos as base64
  const photos = photosResult.rows.map(photo => {
    const data = fs.readFileSync(photo.file_path).toString('base64');
    return { filename: photo.original_filename, data };
  });

  const payload = JSON.stringify({
    crm_case_reference: c.reference,
    client_name: c.client_name,
    client_address: `${c.client_address_line1}${c.client_address_line2 ? ', ' + c.client_address_line2 : ''}, ${c.client_town}, ${c.client_postcode}`,
    vulnerability_flag: c.vulnerability_flag,
    vulnerability_notes: c.vulnerability_notes || '',
    photos,
  });

  const url = new URL(`${SEP_BASE_URL}/instruct`);
  const options = {
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname,
    method: 'POST',
    protocol: url.protocol,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
      'x-api-key': SEP_API_KEY,
    },
  };

  const response = await httpRequest(options, payload);

  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`SEP API returned ${response.status}: ${JSON.stringify(response.body)}`);
  }

  const { triage_reference } = response.body;
  if (!triage_reference) throw new Error('SEP API did not return a triage_reference');

  // Update DB
  await db.query(
    `UPDATE cases SET sep_triage_reference = $1, sep_instructed_at = NOW(), status = 'sent_to_triage', updated_at = NOW()
     WHERE case_id = $2`,
    [triage_reference, caseId]
  );

  await db.query(
    'INSERT INTO triage_reports (case_id, sep_triage_reference, instructed_at) VALUES ($1, $2, NOW())',
    [caseId, triage_reference]
  );

  await db.query(
    'INSERT INTO case_status_history (case_id, from_status, to_status, changed_by, notes) VALUES ($1, $2, $3, $4, $5)',
    [caseId, 'accepted', 'sent_to_triage', userId, `SEP triage instructed. Reference: ${triage_reference}`]
  );

  await auditLogger.log({
    eventType: 'triage_instructed',
    caseId,
    userId,
    description: `Triage instructed with SEP. Reference: ${triage_reference}`,
    metadata: { triage_reference },
  });

  // Notify handler
  const handlerResult = await db.query(
    'SELECT u.email, u.full_name FROM users u JOIN cases c ON c.assigned_handler_id = u.user_id WHERE c.case_id = $1',
    [caseId]
  );
  if (handlerResult.rows[0]) {
    emailService.sendTriageInstructedToHandler({
      handlerEmail: handlerResult.rows[0].email,
      caseRef: c.reference,
      sepRef: triage_reference,
    }).catch(e => logger.warn('Triage notification email failed', { error: e.message }));
  }

  return triage_reference;
}

async function getTriageStatus(triageReference) {
  const url = new URL(`${SEP_BASE_URL}/status/${triageReference}`);
  const options = {
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname,
    method: 'GET',
    protocol: url.protocol,
    headers: { 'x-api-key': SEP_API_KEY },
  };

  const response = await httpRequest(options);
  if (response.status !== 200) throw new Error(`SEP status API returned ${response.status}`);
  return response.body;
}

async function downloadReport(reportUrl, destPath) {
  const url = new URL(reportUrl);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });

  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: url.pathname + url.search,
      headers: { 'x-api-key': SEP_API_KEY },
    }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`Download failed: ${res.statusCode}`));
      const file = fs.createWriteStream(destPath);
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(destPath); });
      file.on('error', reject);
    });

    req.on('error', reject);
    req.setTimeout(REQUEST_TIMEOUT, () => req.destroy(new Error('Download timed out')));
  });
}

module.exports = { instructTriage, getTriageStatus, downloadReport };

const archiver = require('archiver');
const fs = require('fs');
const path = require('path');
const db = require('../db/db');
const logger = require('./logger');
const { generateCoverPage } = require('./coverPageService');

const REQUIRED_DOC_TYPES = [
  'claim_questionnaire',
  'proof_of_identity',
  'proof_of_address',
];

async function checkPackCompleteness(caseId) {
  const [caseResult, docsResult, triageResult] = await Promise.all([
    db.query('SELECT id_script_agreed, status FROM cases WHERE case_id = $1', [caseId]),
    db.query('SELECT document_type FROM case_documents WHERE case_id = $1', [caseId]),
    db.query('SELECT docx_path, pdf_path FROM triage_reports WHERE case_id = $1 ORDER BY report_id DESC LIMIT 1', [caseId]),
  ]);

  const c = caseResult.rows[0];
  if (!c) throw new Error('Case not found');

  const uploadedTypes = docsResult.rows.map(d => d.document_type);
  const triage = triageResult.rows[0];
  const missing = [];

  if (!triage || !triage.docx_path || !fs.existsSync(triage.docx_path)) missing.push('SEP Triage Report (DOCX)');
  if (!uploadedTypes.includes('claim_questionnaire')) missing.push('Claim Questionnaire');
  if (!uploadedTypes.includes('proof_of_identity')) missing.push('Proof of Identity');
  if (!uploadedTypes.includes('proof_of_address')) missing.push('Proof of Address');
  if (!uploadedTypes.includes('cfa')) missing.push('CFA (Conditional Fee Agreement)');
  if (!c.id_script_agreed) missing.push('ID Script Confirmation');

  return { complete: missing.length === 0, missing };
}

async function buildPack(caseId) {
  const completeness = await checkPackCompleteness(caseId);
  if (!completeness.complete) {
    throw new Error(`Pack incomplete. Missing: ${completeness.missing.join(', ')}`);
  }

  const [caseResult, docsResult, triageResult, firmResult] = await Promise.all([
    db.query(`SELECT c.reference, c.client_name, c.client_address_line1, c.client_address_line2, c.client_town, c.client_postcode
              FROM cases c WHERE c.case_id = $1`, [caseId]),
    db.query(
      "SELECT document_type, file_path, original_filename FROM case_documents WHERE case_id = $1 AND document_type IN ('claim_questionnaire','proof_of_identity','proof_of_address','ni_confirmation','id_script_confirmation','cfa')",
      [caseId]
    ),
    db.query('SELECT docx_path, pdf_path FROM triage_reports WHERE case_id = $1 ORDER BY report_id DESC LIMIT 1', [caseId]),
    db.query('SELECT sf.firm_name FROM cases c LEFT JOIN solicitor_firms sf ON c.firm_id = sf.firm_id WHERE c.case_id = $1', [caseId]),
  ]);

  const c = caseResult.rows[0];
  const triage = triageResult.rows[0];
  const firmName = firmResult.rows[0]?.firm_name || 'Solicitor';
  const date = new Date().toISOString().slice(0, 10);
  const clientSurname = c.client_name.split(' ').pop().replace(/[^a-zA-Z0-9]/g, '');
  const zipName = `CasePack_${c.reference}_${clientSurname}_${date}.zip`;

  const packDir = process.env.PACK_DIR || path.join(process.cwd(), 'case-packs');
  const casePackDir = path.join(packDir, c.reference);
  fs.mkdirSync(casePackDir, { recursive: true });
  const zipPath = path.join(casePackDir, zipName);

  // Build document manifest for cover page
  const docLabels = ['SEP Triage Report (DOCX)'];
  for (const doc of docsResult.rows) {
    if (fs.existsSync(doc.file_path)) {
      const label = doc.document_type.replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
      docLabels.push(`${label} — ${doc.original_filename}`);
    }
  }

  // Generate branded cover page PDF
  const propertyAddress = [c.client_address_line1, c.client_address_line2, c.client_town, c.client_postcode]
    .filter(Boolean).join(', ');

  let coverPdfPath = null;
  try {
    coverPdfPath = await generateCoverPage({
      caseRef: c.reference,
      clientName: c.client_name,
      propertyAddress,
      firmName,
      documents: docLabels,
    });
  } catch (err) {
    logger.warn('Cover page generation failed — proceeding without it', { error: err.message, caseId });
  }

  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 6 } });

    output.on('close', resolve);
    archive.on('error', reject);
    archive.pipe(output);

    // Cover page first
    if (coverPdfPath && fs.existsSync(coverPdfPath)) {
      archive.file(coverPdfPath, { name: `00_CoverPage_${c.reference}.pdf` });
    }

    // Triage report (DOCX only)
    if (triage.docx_path && fs.existsSync(triage.docx_path)) {
      archive.file(triage.docx_path, { name: path.basename(triage.docx_path) });
    }

    // Uploaded documents
    for (const doc of docsResult.rows) {
      if (fs.existsSync(doc.file_path)) {
        const label = `${doc.document_type}_${doc.original_filename}`;
        archive.file(doc.file_path, { name: label });
      }
    }

    archive.finalize();
  });

  // Clean up temp cover PDF
  if (coverPdfPath) fs.rmSync(coverPdfPath, { force: true });

  logger.info('Case pack built', { caseId, zipPath });
  return { zipPath, zipName };
}

module.exports = { checkPackCompleteness, buildPack };

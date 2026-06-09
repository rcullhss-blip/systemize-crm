const db = require('../db/db');
const { decrypt } = require('./encryptionService');
const logger = require('./logger');

const HAMMING_THRESHOLD = parseInt(process.env.PHASH_HAMMING_THRESHOLD) || 10;

async function checkDuplicates({ clientName, clientPostcode, ni, niEncrypted }) {
  const flags = [];

  try {
    // 1. NI number exact match
    const allCases = await db.query(
      'SELECT case_id, reference, client_ni_encrypted FROM cases WHERE client_ni_encrypted IS NOT NULL'
    );

    for (const row of allCases.rows) {
      try {
        const existingNi = decrypt(row.client_ni_encrypted);
        if (existingNi && existingNi.toUpperCase().replace(/\s/g, '') === ni.toUpperCase().replace(/\s/g, '')) {
          flags.push({ type: 'ni_match', matchedCaseId: row.case_id });
          break;
        }
      } catch (_) {}
    }

    // 2. Name + postcode exact match
    const normalName = clientName.toUpperCase().trim().replace(/\s+/g, ' ');
    const normalPostcode = clientPostcode.toUpperCase().replace(/\s/g, '');

    const namePostcodeResult = await db.query(
      `SELECT case_id FROM cases
       WHERE UPPER(TRIM(client_name)) = $1
       AND UPPER(REPLACE(client_postcode, ' ', '')) = $2`,
      [normalName, normalPostcode]
    );

    if (namePostcodeResult.rows.length > 0) {
      flags.push({ type: 'name_postcode_match', matchedCaseId: namePostcodeResult.rows[0].case_id });
    }

    // 3. Fuzzy name match with same postcode
    if (flags.length === 0) {
      const postcodeMatches = await db.query(
        "SELECT case_id, client_name FROM cases WHERE UPPER(REPLACE(client_postcode, ' ', '')) = $1",
        [normalPostcode]
      );

      for (const row of postcodeMatches.rows) {
        const distance = levenshtein(normalName, row.client_name.toUpperCase().trim().replace(/\s+/g, ' '));
        if (distance > 0 && distance <= 2) {
          flags.push({ type: 'name_fuzzy_match', matchedCaseId: row.case_id });
          break;
        }
      }
    }
  } catch (err) {
    logger.error('Duplicate detection error', { error: err.message });
  }

  return flags;
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

async function checkPhashDuplicates(newPhash, caseId) {
  if (!newPhash) return [];

  const flags = [];
  try {
    const existingPhotos = await db.query(
      `SELECT cd.document_id, cd.case_id, cd.phash
       FROM case_documents cd
       WHERE cd.phash IS NOT NULL AND cd.case_id != $1 AND cd.document_type = 'photo'`,
      [caseId]
    );

    for (const row of existingPhotos.rows) {
      const distance = hammingDistance(newPhash, row.phash);
      if (distance <= HAMMING_THRESHOLD) {
        flags.push({ type: 'phash_match', matchedCaseId: row.case_id, matchedDocumentId: row.document_id, distance });
      }
    }
  } catch (err) {
    logger.error('pHash duplicate check error', { error: err.message });
  }

  return flags;
}

function hammingDistance(hash1, hash2) {
  if (!hash1 || !hash2 || hash1.length !== hash2.length) return Infinity;
  let dist = 0;
  for (let i = 0; i < hash1.length; i++) {
    if (hash1[i] !== hash2[i]) dist++;
  }
  return dist;
}

module.exports = { checkDuplicates, checkPhashDuplicates, levenshtein, hammingDistance };

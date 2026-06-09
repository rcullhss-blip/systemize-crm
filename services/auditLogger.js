const db = require('../db/db');
const logger = require('./logger');

async function log({ eventType, caseId = null, userId = null, description, ipAddress = null, metadata = null }) {
  try {
    await db.query(
      `INSERT INTO audit_log (event_type, case_id, user_id, description, ip_address, metadata)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [eventType, caseId, userId, description, ipAddress, metadata ? JSON.stringify(metadata) : null]
    );
  } catch (err) {
    logger.error('Audit log write failed', { error: err.message, eventType, caseId, userId });
  }
}

module.exports = { log };

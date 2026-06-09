const db = require('../db/db');
const emailService = require('../services/emailService');
const auditLogger = require('../services/auditLogger');
const logger = require('../services/logger');

const CHECK_INTERVAL_MS = 30 * 60 * 1000; // every 30 min
const WARNING_HOURS = parseInt(process.env.SLA_WARNING_HOURS) || 48;

async function checkSlas() {
  try {
    // Approaching SLA
    const approaching = await db.query(`
      SELECT c.case_id, c.reference, c.client_name, c.status, c.sla_deadline,
             u.email as handler_email, u.full_name as handler_name
      FROM cases c
      LEFT JOIN users u ON c.assigned_handler_id = u.user_id
      WHERE c.sla_deadline BETWEEN NOW() AND NOW() + ($1 * interval '1 hour')
      AND c.status NOT IN ('paid', 'rejected', 'clawback', 'sent_to_solicitor', 'signed_up')
    `, [WARNING_HOURS]);

    for (const c of approaching.rows) {
      if (c.handler_email) {
        await emailService.sendSLAApproachingToHandler({
          handlerEmail: c.handler_email,
          caseRef: c.reference,
          caseId: c.case_id,
          deadline: c.sla_deadline,
          currentStatus: c.status,
        }).catch(e => logger.warn('SLA approaching email failed', { error: e.message }));
      }
    }

    // Breached SLA
    const breached = await db.query(`
      SELECT c.case_id, c.reference, c.client_name, c.status, c.sla_deadline,
             u.email as handler_email, u.full_name as handler_name
      FROM cases c
      LEFT JOIN users u ON c.assigned_handler_id = u.user_id
      WHERE c.sla_deadline < NOW()
      AND c.status NOT IN ('paid', 'rejected', 'clawback', 'sent_to_solicitor', 'signed_up')
      AND NOT EXISTS (
        SELECT 1 FROM audit_log al
        WHERE al.case_id = c.case_id AND al.event_type = 'sla_breach_alerted'
        AND al.created_at > NOW() - interval '24 hours'
      )
    `);

    for (const c of breached.rows) {
      await emailService.sendSLABreachedToHandlerAndAdmin({
        handlerEmail: c.handler_email,
        caseRef: c.reference,
        caseId: c.case_id,
        currentStatus: c.status,
        deadline: c.sla_deadline,
      }).catch(e => logger.warn('SLA breach email failed', { error: e.message }));

      await auditLogger.log({
        eventType: 'sla_breach_alerted',
        caseId: c.case_id,
        description: `SLA breach alert sent for case ${c.reference}`,
      });
    }

    if (approaching.rows.length > 0 || breached.rows.length > 0) {
      logger.info('SLA check complete', { approaching: approaching.rows.length, breached: breached.rows.length });
    }
  } catch (err) {
    logger.error('SLA monitor error', { error: err.message });
  }
}

let timer;

function start() {
  timer = setInterval(checkSlas, CHECK_INTERVAL_MS);
  logger.info('SLA monitor started');
}

function stop() {
  if (timer) clearInterval(timer);
}

module.exports = { start, stop, checkSlas };

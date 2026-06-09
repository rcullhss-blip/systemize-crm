const db = require('../db/db');
const emailService = require('../services/emailService');
const logger = require('../services/logger');

const CHECK_INTERVAL_MS = 60 * 60 * 1000; // hourly

async function markExpiredPacks() {
  try {
    // Mark expired links
    const expired = await db.query(`
      UPDATE dispatch_events SET status = 'expired'
      WHERE status = 'sent' AND pack_expires_at < NOW()
      RETURNING dispatch_id, case_id
    `);

    // Alert for links that expired without being downloaded
    const undownloaded = await db.query(`
      SELECT de.dispatch_id, de.case_id, c.reference, c.client_name,
             sf.firm_name, u.email as handler_email
      FROM dispatch_events de
      JOIN cases c ON de.case_id = c.case_id
      JOIN solicitor_firms sf ON de.firm_id = sf.firm_id
      LEFT JOIN users u ON c.assigned_handler_id = u.user_id
      WHERE de.status = 'expired' AND de.pack_downloaded_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM pack_access_log pal
        WHERE pal.dispatch_id = de.dispatch_id AND pal.result = 'success'
      )
      AND de.dispatched_at > NOW() - interval '8 days'
    `);

    for (const d of undownloaded.rows) {
      await emailService.sendPackExpiredUndownloadedAlert({
        handlerEmail: d.handler_email,
        caseRef: d.reference,
        caseId: d.case_id,
        firmName: d.firm_name,
      }).catch(e => logger.warn('Pack expiry alert failed', { error: e.message }));
    }

    if (expired.rows.length > 0) {
      logger.info('Pack expiry job complete', { expired: expired.rows.length, alertsSent: undownloaded.rows.length });
    }
  } catch (err) {
    logger.error('Pack expiry job error', { error: err.message });
  }
}

let timer;

function start() {
  timer = setInterval(markExpiredPacks, CHECK_INTERVAL_MS);
  logger.info('Pack expiry job started');
}

function stop() {
  if (timer) clearInterval(timer);
}

module.exports = { start, stop, markExpiredPacks };

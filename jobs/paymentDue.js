const db = require('../db/db');
const emailService = require('../services/emailService');
const logger = require('../services/logger');

const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // daily

async function checkPaymentsDue() {
  try {
    const result = await db.query(`
      SELECT p.payment_id, p.fee_amount, p.due_date,
             c.reference, c.client_name,
             i.company_name as introducer_name
      FROM payments p
      JOIN cases c ON p.case_id = c.case_id
      JOIN introducers i ON p.introducer_id = i.introducer_id
      WHERE p.status IN ('pending', 'due')
        AND p.due_date BETWEEN NOW() AND NOW() + interval '7 days'
      ORDER BY p.due_date
    `);

    if (result.rows.length === 0) return;

    // Mark as 'due' so they show correctly
    const ids = result.rows.map(r => r.payment_id);
    await db.query(
      `UPDATE payments SET status = 'due' WHERE payment_id = ANY($1) AND status = 'pending'`,
      [ids]
    );

    const totalAmount = result.rows.reduce((s, r) => s + (parseFloat(r.fee_amount) || 0), 0);

    await emailService.sendPaymentDueAlert({
      adminEmail: process.env.ADMIN_ALERT_EMAIL,
      paymentsCount: result.rows.length,
      totalAmount,
      dueThisWeek: result.rows,
    });

    logger.info('Payment due alert sent', { count: result.rows.length, total: totalAmount });
  } catch (err) {
    logger.error('Payment due job error', { error: err.message });
  }
}

let timer;

function start() {
  checkPaymentsDue().catch(() => {});
  timer = setInterval(checkPaymentsDue, CHECK_INTERVAL_MS);
  logger.info('Payment due job started');
}

function stop() {
  if (timer) clearInterval(timer);
}

module.exports = { start, stop, checkPaymentsDue };

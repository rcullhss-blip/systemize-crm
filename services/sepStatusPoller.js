const db = require('../db/db');
const { getTriageStatus } = require('./sepTriageApi');
const logger = require('./logger');
// Lazy-load to avoid circular dependency at module init time
let processTriageReport;

const POLL_INTERVAL_MS = (parseInt(process.env.SEP_TRIAGE_POLL_INTERVAL_MINUTES) || 10) * 60 * 1000;

let pollTimer;

async function pollAll() {
  try {
    const cases = await db.query(
      "SELECT case_id, sep_triage_reference, reference FROM cases WHERE status = 'sent_to_triage' AND sep_triage_reference IS NOT NULL"
    );

    for (const c of cases.rows) {
      try {
        const statusData = await getTriageStatus(c.sep_triage_reference);
        const stage = statusData.stage || statusData.status;

        await db.query(
          'UPDATE cases SET sep_triage_stage = $1, updated_at = NOW() WHERE case_id = $2',
          [stage, c.case_id]
        );

        logger.debug('SEP poll updated', { caseId: c.case_id, stage });

        if (stage === 'report_complete') {
          // Check if already processed (idempotency)
          const already = await db.query(
            'SELECT 1 FROM triage_reports WHERE sep_triage_reference = $1 AND report_received_at IS NOT NULL',
            [c.sep_triage_reference]
          );
          if (already.rows.length > 0) continue;

          logger.info('SEP report complete — processing via poller', { caseId: c.case_id });

          if (!processTriageReport) {
            processTriageReport = require('../routes/sepTriage').processTriageReport;
          }

          const caseRow = await db.query(
            'SELECT case_id, reference, sep_triage_reference, status FROM cases WHERE case_id = $1',
            [c.case_id]
          );

          const reportUrl = statusData.report_docx_url || statusData.report_url || null;
          if (!reportUrl) {
            logger.warn('Poller: report_complete but no report URL in status response', { caseId: c.case_id, statusData });
          } else {
            processTriageReport({
              caseData: caseRow.rows[0],
              triage_reference: c.sep_triage_reference,
              completed_at: statusData.completed_at || null,
              report_docx_url: reportUrl,
            }).catch(err => {
              logger.error('Poller: processTriageReport failed', { caseId: c.case_id, error: err.message });
            });
          }
        }
      } catch (err) {
        logger.warn('SEP poll failed for case', { caseId: c.case_id, error: err.message });
      }
    }
  } catch (err) {
    logger.error('SEP poll job error', { error: err.message });
  }
}

function start() {
  pollTimer = setInterval(pollAll, POLL_INTERVAL_MS);
  logger.info(`SEP status poller started (interval: ${POLL_INTERVAL_MS / 60000} min)`);
}

function stop() {
  if (pollTimer) clearInterval(pollTimer);
}

module.exports = { start, stop, pollAll };

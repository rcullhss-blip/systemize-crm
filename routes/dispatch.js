const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const db = require('../db/db');
const solicitorDispatch = require('../services/solicitorDispatch');
const auditLogger = require('../services/auditLogger');
const emailService = require('../services/emailService');
const { requireStaffAuth } = require('../middleware/requireAuth');
const { requireMinRole } = require('../middleware/requireRole');
const { packDownloadLimiter } = require('../middleware/rateLimit');
const logger = require('../services/logger');

// POST /admin/dispatch/:caseId — trigger dispatch
router.post('/:caseId', requireStaffAuth, async (req, res) => {
  const caseId = parseInt(req.params.caseId);
  try {
    const result = await solicitorDispatch.dispatch(caseId, req.session.userId);
    res.json({ success: true, ...result });
  } catch (err) {
    logger.error('Dispatch failed', { error: err.message, caseId });
    res.status(400).json({ error: err.message });
  }
});

// POST /admin/dispatch/:dispatchId/revoke — revoke a link (admin/senior only)
router.post('/:dispatchId/revoke', requireStaffAuth, requireMinRole('senior_handler'), async (req, res) => {
  const dispatchId = parseInt(req.params.dispatchId);
  const { reason } = req.body;

  try {
    const result = await db.query(
      "UPDATE dispatch_events SET status = 'revoked' WHERE dispatch_id = $1 AND status IN ('sent', 'downloaded') RETURNING case_id",
      [dispatchId]
    );

    if (!result.rows[0]) {
      return res.status(400).json({ error: 'Dispatch event not found or already revoked.' });
    }

    await auditLogger.log({
      eventType: 'dispatch_link_revoked',
      caseId: result.rows[0].case_id,
      userId: req.session.userId,
      description: `Pack download link revoked. Reason: ${reason || 'Not specified'}`,
      ipAddress: req.ip,
      metadata: { dispatch_id: dispatchId, reason },
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to revoke link.' });
  }
});

// GET /pack/:token — public download endpoint (unauthenticated — token IS the auth)
router.get('/download/:token', packDownloadLimiter, async (req, res) => {
  const token = req.params.token;
  const ip = req.ip;
  const userAgent = req.headers['user-agent'] || '';
  const tokenSuffix = token.slice(-8); // only log last 8 chars

  let dispatchId = null;

  async function logAccess(result) {
    if (dispatchId) {
      await db.query(
        'INSERT INTO pack_access_log (dispatch_id, ip_address, user_agent, token_suffix, result) VALUES ($1, $2, $3, $4, $5)',
        [dispatchId, ip, userAgent, tokenSuffix, result]
      ).catch(() => {});
    }
  }

  try {
    const result = await db.query(
      `SELECT de.*, sf.firm_name, c.reference, c.client_name, c.case_id,
              u.email as handler_email, u.full_name as handler_name
       FROM dispatch_events de
       LEFT JOIN solicitor_firms sf ON de.firm_id = sf.firm_id
       LEFT JOIN cases c ON de.case_id = c.case_id
       LEFT JOIN users u ON c.assigned_handler_id = u.user_id
       WHERE de.pack_token = $1`,
      [token]
    );

    const dispatch = result.rows[0];

    if (!dispatch) {
      await db.query(
        'INSERT INTO pack_access_log (ip_address, user_agent, token_suffix, result) VALUES ($1, $2, $3, $4)',
        [ip, userAgent, tokenSuffix, 'not_found']
      ).catch(() => {});
      return res.status(404).send('Download link not found.');
    }

    dispatchId = dispatch.dispatch_id;

    if (dispatch.status === 'revoked') {
      await logAccess('revoked');
      return res.status(410).send('This download link has been revoked. Please contact Systemize Solutions.');
    }

    if (dispatch.status === 'expired' || new Date(dispatch.pack_expires_at) < new Date()) {
      if (dispatch.status !== 'expired') {
        await db.query("UPDATE dispatch_events SET status = 'expired' WHERE dispatch_id = $1", [dispatch.dispatch_id]);
      }
      await logAccess('expired');
      return res.status(410).send('This download link has expired. Please contact Systemize Solutions for a new link.');
    }

    if (!dispatch.pack_file_path || !fs.existsSync(dispatch.pack_file_path)) {
      await logAccess('not_found');
      logger.error('Pack file missing on disk', { dispatchId, path: dispatch.pack_file_path });
      return res.status(500).send('Case pack file not found. Please contact Systemize Solutions.');
    }

    await logAccess('success');

    // Update first download timestamp
    if (!dispatch.pack_downloaded_at) {
      await db.query(
        "UPDATE dispatch_events SET pack_downloaded_at = NOW(), status = 'downloaded' WHERE dispatch_id = $1",
        [dispatch.dispatch_id]
      );

      // Notify handler on first download
      if (dispatch.handler_email) {
        emailService.sendPackDownloadedToHandler({
          handlerEmail: dispatch.handler_email,
          caseRef: dispatch.reference,
          firmName: dispatch.firm_name,
          downloadedAt: new Date(),
        }).catch(e => logger.warn('Pack downloaded notification failed', { error: e.message }));
      }
    }

    await auditLogger.log({
      eventType: 'pack_downloaded',
      caseId: dispatch.case_id,
      description: `Case pack downloaded by ${dispatch.firm_name} from IP ${ip}`,
      ipAddress: ip,
      metadata: { dispatch_id: dispatch.dispatch_id, firm_name: dispatch.firm_name },
    });

    const filename = path.basename(dispatch.pack_file_path);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/zip');
    fs.createReadStream(dispatch.pack_file_path).pipe(res);

  } catch (err) {
    logger.error('Pack download error', { error: err.message });
    await logAccess('not_found');
    res.status(500).send('An error occurred. Please try again or contact Systemize Solutions.');
  }
});

module.exports = router;

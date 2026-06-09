const express = require('express');
const router = express.Router();
const db = require('../db/db');
const auditLogger = require('../services/auditLogger');
const emailService = require('../services/emailService');
const { requireStaffAuth } = require('../middleware/requireAuth');
const { requireMinRole } = require('../middleware/requireRole');
const logger = require('../services/logger');

router.use(requireStaffAuth, requireMinRole('senior_handler'));

// GET /admin/payments — list all payment records
router.get('/', async (req, res) => {
  try {
    const { introducer_id, status, from_date, to_date, page = 1 } = req.query;
    const limit = 50;
    const offset = (parseInt(page) - 1) * limit;

    const conditions = [];
    const params = [];

    if (introducer_id) { params.push(parseInt(introducer_id)); conditions.push(`p.introducer_id = $${params.length}`); }
    if (status) { params.push(status); conditions.push(`p.status = $${params.length}`); }
    if (from_date) { params.push(from_date); conditions.push(`p.due_date >= $${params.length}`); }
    if (to_date) { params.push(to_date); conditions.push(`p.due_date <= $${params.length}`); }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const filterParams = [...params]; // params without limit/offset
    params.push(limit, offset);

    const [paymentsResult, totalsResult, introducersResult] = await Promise.all([
      db.query(`
        SELECT p.*, c.reference, c.client_name, c.status as case_status,
               i.company_name as introducer_name, u.full_name as created_by_name
        FROM payments p
        JOIN cases c ON p.case_id = c.case_id
        JOIN introducers i ON p.introducer_id = i.introducer_id
        LEFT JOIN users u ON p.created_by = u.user_id
        ${where}
        ORDER BY p.due_date DESC NULLS LAST, p.created_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}
      `, params),

      db.query(`
        SELECT
          COUNT(*) FILTER (WHERE p.status = 'pending') as pending,
          COUNT(*) FILTER (WHERE p.status = 'due') as due,
          COUNT(*) FILTER (WHERE p.status = 'paid') as paid,
          COUNT(*) FILTER (WHERE p.status = 'clawback') as clawback,
          COALESCE(SUM(p.fee_amount) FILTER (WHERE p.status IN ('pending','due')), 0) as outstanding,
          COALESCE(SUM(p.fee_amount) FILTER (WHERE p.status = 'paid'), 0) as total_paid
        FROM payments p
        ${where}
      `, filterParams),

      db.query('SELECT introducer_id, company_name FROM introducers WHERE active = TRUE ORDER BY company_name'),
    ]);

    res.render('admin/payments', {
      payments: paymentsResult.rows,
      totals: totalsResult.rows[0],
      introducers: introducersResult.rows,
      filters: req.query,
      page: parseInt(page),
      hasMore: paymentsResult.rows.length === limit,
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    logger.error('Payments list error', { error: err.message });
    res.status(500).render('error', { message: 'Failed to load payments.' });
  }
});

// POST /admin/payments — create payment record
router.post('/', async (req, res) => {
  const { case_id, fee_amount, due_date, clawback_end_date } = req.body;

  try {
    const caseResult = await db.query(
      'SELECT introducer_id, reference, status FROM cases WHERE case_id = $1',
      [parseInt(case_id)]
    );
    if (!caseResult.rows[0]) return res.status(404).json({ error: 'Case not found.' });

    const c = caseResult.rows[0];
    if (!['signed_up', 'paid'].includes(c.status)) {
      return res.status(400).json({ error: 'Payment can only be created for cases at Signed Up or Paid status.' });
    }

    const existing = await db.query('SELECT payment_id FROM payments WHERE case_id = $1', [parseInt(case_id)]);
    if (existing.rows.length > 0) {
      return res.status(400).json({ error: 'A payment record already exists for this case.' });
    }

    const result = await db.query(
      `INSERT INTO payments (case_id, introducer_id, fee_amount, due_date, clawback_end_date, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6) RETURNING payment_id`,
      [parseInt(case_id), c.introducer_id, parseFloat(fee_amount), due_date || null, clawback_end_date || null, req.session.userId]
    );

    await auditLogger.log({
      eventType: 'payment_created',
      caseId: parseInt(case_id),
      userId: req.session.userId,
      description: `Payment record created for case ${c.reference} — £${parseFloat(fee_amount).toFixed(2)}`,
      ipAddress: req.ip,
      metadata: { payment_id: result.rows[0].payment_id, fee_amount },
    });

    res.json({ success: true, payment_id: result.rows[0].payment_id });
  } catch (err) {
    logger.error('Payment create error', { error: err.message });
    res.status(500).json({ error: 'Failed to create payment record.' });
  }
});

// PUT /admin/payments/:id/mark-paid
router.put('/:id/mark-paid', async (req, res) => {
  const paymentId = parseInt(req.params.id);
  const { paid_date, payment_method } = req.body;

  try {
    const result = await db.query(
      `UPDATE payments SET status = 'paid', paid_date = $1, payment_method = $2
       WHERE payment_id = $3 AND status != 'paid'
       RETURNING case_id`,
      [paid_date || new Date().toISOString().slice(0, 10), payment_method || 'bank_transfer', paymentId]
    );

    if (!result.rows[0]) return res.status(404).json({ error: 'Payment not found or already marked paid.' });

    const caseId = result.rows[0].case_id;
    await db.query("UPDATE cases SET status = 'paid', updated_at = NOW() WHERE case_id = $1 AND status = 'signed_up'", [caseId]);

    await auditLogger.log({
      eventType: 'payment_marked_paid',
      caseId,
      userId: req.session.userId,
      description: `Payment ${paymentId} marked as paid`,
      ipAddress: req.ip,
      metadata: { payment_id: paymentId, paid_date, payment_method },
    });

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to mark payment as paid.' });
  }
});

// PUT /admin/payments/:id/clawback
router.put('/:id/clawback', async (req, res) => {
  const paymentId = parseInt(req.params.id);
  const { clawback_notes } = req.body;

  try {
    const result = await db.query(
      `UPDATE payments SET status = 'clawback', clawback_flag = TRUE, clawback_notes = $1
       WHERE payment_id = $2
       RETURNING case_id, fee_amount`,
      [clawback_notes || '', paymentId]
    );

    if (!result.rows[0]) return res.status(404).json({ error: 'Payment not found.' });

    const { case_id: caseId, fee_amount: feeAmount } = result.rows[0];
    await db.query("UPDATE cases SET status = 'clawback', updated_at = NOW() WHERE case_id = $1", [caseId]);

    await auditLogger.log({
      eventType: 'payment_clawback',
      caseId,
      userId: req.session.userId,
      description: `Payment ${paymentId} flagged for clawback: ${clawback_notes}`,
      ipAddress: req.ip,
      metadata: { payment_id: paymentId, clawback_notes },
    });

    // Notify the introducer by email
    const introData = await db.query(`
      SELECT i.contact_email, c.reference
      FROM cases c
      JOIN introducers i ON c.introducer_id = i.introducer_id
      WHERE c.case_id = $1
    `, [caseId]);
    const intro = introData.rows[0];
    if (intro?.contact_email) {
      emailService.sendClawbackNoticeToIntroducer({
        introducerEmail: intro.contact_email,
        caseRef: intro.reference,
        caseId,
        feeAmount,
        reason: clawback_notes,
      }).catch(e => logger.warn('Clawback email failed', { error: e.message }));
    }

    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to flag clawback.' });
  }
});

// GET /admin/payments/export.csv — full CSV export
router.get('/export.csv', async (req, res) => {
  try {
    const { introducer_id, status, from_date, to_date } = req.query;
    const conditions = [];
    const params = [];

    if (introducer_id) { params.push(parseInt(introducer_id)); conditions.push(`p.introducer_id = $${params.length}`); }
    if (status) { params.push(status); conditions.push(`p.status = $${params.length}`); }
    if (from_date) { params.push(from_date); conditions.push(`p.due_date >= $${params.length}`); }
    if (to_date) { params.push(to_date); conditions.push(`p.due_date <= $${params.length}`); }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

    const result = await db.query(`
      SELECT p.payment_id, i.company_name as introducer, c.reference as case_ref,
             c.client_name, p.fee_amount, p.due_date, p.paid_date,
             p.payment_method, p.status, p.clawback_flag, p.clawback_notes, p.created_at
      FROM payments p
      JOIN cases c ON p.case_id = c.case_id
      JOIN introducers i ON p.introducer_id = i.introducer_id
      ${where}
      ORDER BY i.company_name, p.due_date DESC
    `, params);

    const headers = ['Payment ID', 'Introducer', 'Case Ref', 'Client', 'Fee (£)', 'Due Date', 'Paid Date', 'Method', 'Status', 'Clawback', 'Clawback Notes', 'Created'];
    const rows = result.rows.map(r => [
      r.payment_id, r.introducer, r.case_ref, r.client_name,
      r.fee_amount ? parseFloat(r.fee_amount).toFixed(2) : '',
      r.due_date ? new Date(r.due_date).toLocaleDateString('en-GB') : '',
      r.paid_date ? new Date(r.paid_date).toLocaleDateString('en-GB') : '',
      r.payment_method || '', r.status, r.clawback_flag ? 'Yes' : 'No',
      r.clawback_notes || '', new Date(r.created_at).toLocaleDateString('en-GB'),
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));

    const csv = [headers.join(','), ...rows].join('\n');
    const date = new Date().toISOString().slice(0, 10);

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="payments_export_${date}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: 'Export failed.' });
  }
});

// GET /admin/payments/mi — MI reports
router.get('/mi', async (req, res) => {
  try {
    const { from_date, to_date } = req.query;
    const fromParam = from_date || new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10);
    const toParam = to_date || new Date().toISOString().slice(0, 10);

    const [pipelineResult, performanceResult, financialResult, rejectionResult] = await Promise.all([
      // Pipeline: cases at each status
      db.query(`
        SELECT status, COUNT(*) as count,
               ROUND(AVG(EXTRACT(EPOCH FROM (NOW() - submitted_at)) / 86400), 1) as avg_days_in_system
        FROM cases
        GROUP BY status ORDER BY count DESC
      `),

      // Per-introducer performance
      db.query(`
        SELECT i.company_name,
               COUNT(c.case_id) FILTER (WHERE c.submitted_at::date BETWEEN $1 AND $2) as submitted,
               COUNT(c.case_id) FILTER (WHERE c.status = 'accepted' AND c.submitted_at::date BETWEEN $1 AND $2) as accepted,
               COUNT(c.case_id) FILTER (WHERE c.status = 'rejected' AND c.submitted_at::date BETWEEN $1 AND $2) as rejected,
               COUNT(c.case_id) FILTER (WHERE c.status IN ('sent_to_triage','survey_completed') AND c.submitted_at::date BETWEEN $1 AND $2) as in_triage,
               COUNT(c.case_id) FILTER (WHERE c.status IN ('sent_to_solicitor','signed_up','paid') AND c.submitted_at::date BETWEEN $1 AND $2) as converted,
               COUNT(c.case_id) FILTER (WHERE c.status = 'paid' AND c.submitted_at::date BETWEEN $1 AND $2) as paid_count,
               COALESCE(SUM(p.fee_amount) FILTER (WHERE p.status = 'paid' AND p.created_at::date BETWEEN $1 AND $2), 0) as fees_paid,
               COALESCE(SUM(p.fee_amount) FILTER (WHERE p.status IN ('pending','due') AND p.created_at::date BETWEEN $1 AND $2), 0) as fees_outstanding
        FROM introducers i
        LEFT JOIN cases c ON c.introducer_id = i.introducer_id
        LEFT JOIN payments p ON p.introducer_id = i.introducer_id
        WHERE i.active = TRUE
        GROUP BY i.introducer_id, i.company_name
        ORDER BY submitted DESC
      `, [fromParam, toParam]),

      // Financial summary
      db.query(`
        SELECT
          COALESCE(SUM(fee_amount) FILTER (WHERE status = 'paid'), 0) as total_paid,
          COALESCE(SUM(fee_amount) FILTER (WHERE status IN ('pending','due')), 0) as total_outstanding,
          COALESCE(SUM(fee_amount) FILTER (WHERE status = 'clawback'), 0) as total_clawback,
          COUNT(*) FILTER (WHERE status = 'paid') as paid_count,
          COUNT(*) FILTER (WHERE status IN ('pending','due')) as pending_count,
          COUNT(*) FILTER (WHERE status = 'clawback') as clawback_count
        FROM payments
      `),

      // Rejection analysis
      db.query(`
        SELECT i.company_name, csh.rejection_reason, COUNT(*) as count
        FROM case_status_history csh
        JOIN cases c ON csh.case_id = c.case_id
        JOIN introducers i ON c.introducer_id = i.introducer_id
        WHERE csh.to_status = 'rejected'
          AND csh.rejection_reason IS NOT NULL
          AND csh.changed_at::date BETWEEN $1 AND $2
        GROUP BY i.company_name, csh.rejection_reason
        ORDER BY count DESC
        LIMIT 50
      `, [fromParam, toParam]),
    ]);

    res.render('admin/mi-reports', {
      pipeline: pipelineResult.rows,
      performance: performanceResult.rows,
      financial: financialResult.rows[0],
      rejections: rejectionResult.rows,
      filters: { from_date: fromParam, to_date: toParam },
      user: { role: req.session.role, fullName: req.session.fullName },
    });
  } catch (err) {
    logger.error('MI reports error', { error: err.message });
    res.status(500).render('error', { message: 'Failed to load MI reports.' });
  }
});

// GET /admin/payments/mi/export.csv
router.get('/mi/export.csv', async (req, res) => {
  try {
    const { from_date, to_date } = req.query;
    const fromParam = from_date || new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().slice(0, 10);
    const toParam = to_date || new Date().toISOString().slice(0, 10);

    const result = await db.query(`
      SELECT i.company_name,
             COUNT(c.case_id) FILTER (WHERE c.submitted_at::date BETWEEN $1 AND $2) as submitted,
             COUNT(c.case_id) FILTER (WHERE c.status = 'accepted' AND c.submitted_at::date BETWEEN $1 AND $2) as accepted,
             COUNT(c.case_id) FILTER (WHERE c.status = 'rejected' AND c.submitted_at::date BETWEEN $1 AND $2) as rejected,
             COUNT(c.case_id) FILTER (WHERE c.status IN ('sent_to_solicitor','signed_up','paid') AND c.submitted_at::date BETWEEN $1 AND $2) as converted,
             COALESCE(SUM(p.fee_amount) FILTER (WHERE p.status = 'paid' AND p.created_at::date BETWEEN $1 AND $2), 0) as fees_paid,
             COALESCE(SUM(p.fee_amount) FILTER (WHERE p.status IN ('pending','due') AND p.created_at::date BETWEEN $1 AND $2), 0) as fees_outstanding
      FROM introducers i
      LEFT JOIN cases c ON c.introducer_id = i.introducer_id
      LEFT JOIN payments p ON p.introducer_id = i.introducer_id
      WHERE i.active = TRUE
      GROUP BY i.introducer_id, i.company_name
      ORDER BY submitted DESC
    `, [fromParam, toParam]);

    const headers = ['Introducer', 'Submitted', 'Accepted', 'Rejected', 'Converted', 'Fees Paid (£)', 'Fees Outstanding (£)'];
    const rows = result.rows.map(r => [
      r.company_name, r.submitted, r.accepted, r.rejected, r.converted,
      parseFloat(r.fees_paid).toFixed(2), parseFloat(r.fees_outstanding).toFixed(2),
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(','));

    const csv = [headers.join(','), ...rows].join('\n');
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="mi_report_${fromParam}_${toParam}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: 'Export failed.' });
  }
});

// GET /admin/payments/introducer/:id/statement — monthly statement data
router.get('/introducer/:id/statement', async (req, res) => {
  const introducerId = parseInt(req.params.id);
  const { year, month } = req.query;
  const y = parseInt(year) || new Date().getFullYear();
  const m = parseInt(month) || new Date().getMonth() + 1;

  try {
    const [introResult, stmtResult] = await Promise.all([
      db.query('SELECT * FROM introducers WHERE introducer_id = $1', [introducerId]),
      db.query(`
        SELECT p.payment_id, c.reference, c.client_name, p.fee_amount,
               p.due_date, p.paid_date, p.status, p.clawback_flag, p.clawback_notes
        FROM payments p
        JOIN cases c ON p.case_id = c.case_id
        WHERE p.introducer_id = $1
          AND EXTRACT(YEAR FROM COALESCE(p.paid_date, p.due_date, p.created_at)) = $2
          AND EXTRACT(MONTH FROM COALESCE(p.paid_date, p.due_date, p.created_at)) = $3
        ORDER BY p.due_date NULLS LAST
      `, [introducerId, y, m]),
    ]);

    if (!introResult.rows[0]) return res.status(404).json({ error: 'Introducer not found.' });

    const statement = {
      introducer: introResult.rows[0],
      year: y,
      month: m,
      monthName: new Date(y, m - 1).toLocaleString('en-GB', { month: 'long' }),
      payments: stmtResult.rows,
      total_gross: stmtResult.rows.reduce((s, r) => s + (parseFloat(r.fee_amount) || 0), 0),
      total_clawback: stmtResult.rows.filter(r => r.clawback_flag).reduce((s, r) => s + (parseFloat(r.fee_amount) || 0), 0),
      total_paid: stmtResult.rows.filter(r => r.status === 'paid').reduce((s, r) => s + (parseFloat(r.fee_amount) || 0), 0),
    };
    statement.total_net = statement.total_gross - statement.total_clawback;

    res.json({ success: true, statement });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load statement.' });
  }
});

module.exports = router;

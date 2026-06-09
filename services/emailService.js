const nodemailer = require('nodemailer');
const db = require('../db/db');
const logger = require('./logger');

let transporter;

function getTransporter() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: parseInt(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_PORT === '465',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });
  }
  return transporter;
}

async function sendWithRetry(options, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const info = await getTransporter().sendMail(options);
      logger.info('Email sent', { to: options.to, subject: options.subject, messageId: info.messageId });
      return info;
    } catch (err) {
      lastError = err;
      logger.warn(`Email send attempt ${attempt} failed`, { error: err.message, to: options.to });
      if (attempt < maxAttempts) await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
  logger.error('Email send failed permanently', { error: lastError.message, to: options.to, subject: options.subject });
  await notifyAdminEmailFailed(options);
  throw lastError;
}

async function notifyAdminEmailFailed(failedOptions) {
  try {
    await getTransporter().sendMail({
      from: `"${process.env.EMAIL_FROM_NAME}" <${process.env.EMAIL_FROM_ADDRESS}>`,
      to: process.env.ADMIN_ALERT_EMAIL,
      subject: 'SYSTEM ALERT — Email delivery failure',
      text: `Failed to deliver email to: ${failedOptions.to}\nSubject: ${failedOptions.subject}`,
    });
  } catch (_) {}
}

async function send({ to, subject, html, text }) {
  return sendWithRetry({
    from: `"${process.env.EMAIL_FROM_NAME}" <${process.env.EMAIL_FROM_ADDRESS}>`,
    to,
    subject,
    html,
    text,
  });
}

// --- Email templates ---

async function sendCaseSubmittedToHandler({ handlerEmail, handlerName, caseRef, clientName, introducerName, propertyAddress, caseId }) {
  return send({
    to: handlerEmail,
    subject: `New case submitted — ${clientName}`,
    html: `
      <p>Hi ${handlerName},</p>
      <p>A new HDR case has been submitted.</p>
      <ul>
        <li><strong>Case Reference:</strong> ${caseRef}</li>
        <li><strong>Client:</strong> ${clientName}</li>
        <li><strong>Property:</strong> ${propertyAddress}</li>
        <li><strong>Introducer:</strong> ${introducerName}</li>
      </ul>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case in CRM</a></p>
    `,
  });
}

async function sendCaseAcceptedToIntroducer({ introducerEmail, caseRef, clientName }) {
  return send({
    to: introducerEmail,
    subject: `Your case has been accepted — ${caseRef}`,
    html: `
      <p>Good news — the case for <strong>${clientName}</strong> (${caseRef}) has been reviewed and accepted by our team.</p>
      <p>We will now arrange a professional triage survey of the property. We'll keep you updated as things progress.</p>
      <p><a href="${process.env.BASE_URL}/portal">View in your portal</a></p>
    `,
  });
}

async function sendCaseRejectedToIntroducer({ introducerEmail, caseRef, clientName, reason }) {
  return send({
    to: introducerEmail,
    subject: `Update on your case — ${caseRef}`,
    html: `
      <p>We have completed our review of the case for <strong>${clientName}</strong> (${caseRef}).</p>
      <p>Unfortunately, we are unable to accept this case at this time.</p>
      <p><strong>Reason:</strong> ${reason}</p>
      <p>If you have questions, please contact us at <a href="mailto:${process.env.EMAIL_FROM_ADDRESS}">${process.env.EMAIL_FROM_ADDRESS}</a>.</p>
    `,
  });
}

async function sendMoreInfoRequestedToIntroducer({ introducerEmail, caseRef, clientName, message, caseId }) {
  return send({
    to: introducerEmail,
    subject: `Action required — ${caseRef}`,
    html: `
      <p>Our team has reviewed the case for <strong>${clientName}</strong> (${caseRef}) and requires some additional information before we can proceed.</p>
      <p><strong>What we need:</strong></p>
      <p>${message}</p>
      <p><a href="${process.env.BASE_URL}/portal/cases/${caseId}">Submit the requested information here</a></p>
    `,
  });
}

async function sendTriageInstructedToHandler({ handlerEmail, caseRef, sepRef }) {
  return send({
    to: handlerEmail,
    subject: `Triage instructed — ${caseRef}`,
    html: `
      <p>A triage instruction has been sent to SEP Resource Solutions for case <strong>${caseRef}</strong>.</p>
      <p><strong>SEP Triage Reference:</strong> ${sepRef}</p>
      <p>Expected turnaround: 3–5 working days. You will be notified when the report is received.</p>
    `,
  });
}

async function sendTriageReportReceivedToHandler({ handlerEmail, caseRef, caseId }) {
  return send({
    to: handlerEmail,
    subject: `Triage report received — ${caseRef}`,
    html: `
      <p>The SEP triage report for case <strong>${caseRef}</strong> has been received and stored in the case file.</p>
      <p>The case is now ready for review and solicitor dispatch.</p>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case</a></p>
    `,
  });
}

async function sendDispatchedToSolicitor({ firmEmail, firmName, caseRef, clientName, propertyAddress, packToken, expiryDate, handlerName, handlerEmail }) {
  const downloadUrl = `${process.env.PACK_BASE_URL}/${packToken}`;
  return send({
    to: firmEmail,
    subject: `New HDR case — ${clientName} — ${caseRef}`,
    html: `
      <p>Dear ${firmName},</p>
      <p>Please find below details of a new housing disrepair case for your consideration.</p>
      <ul>
        <li><strong>Client:</strong> ${clientName}</li>
        <li><strong>Case Reference:</strong> ${caseRef}</li>
        <li><strong>Property:</strong> ${propertyAddress}</li>
      </ul>
      <p><strong>Download the full case pack here:</strong><br>
      <a href="${downloadUrl}">${downloadUrl}</a></p>
      <p><strong>This link expires on ${expiryDate}.</strong> Please download the pack before this date.</p>
      <p>If you have any questions, please contact your Systemize Solutions handler:<br>
      ${handlerName} — <a href="mailto:${handlerEmail}">${handlerEmail}</a></p>
      <p>Kind regards,<br>Systemize Solutions</p>
    `,
  });
}

async function sendPackDownloadedToHandler({ handlerEmail, caseRef, firmName, downloadedAt }) {
  return send({
    to: handlerEmail,
    subject: `Case pack downloaded — ${caseRef}`,
    html: `
      <p>The case pack for <strong>${caseRef}</strong> has been downloaded by <strong>${firmName}</strong>.</p>
      <p><strong>Downloaded at:</strong> ${new Date(downloadedAt).toLocaleString('en-GB', { timeZone: 'Europe/London' })}</p>
    `,
  });
}

async function sendSLAApproachingToHandler({ handlerEmail, caseRef, caseId, deadline, currentStatus }) {
  return send({
    to: handlerEmail,
    subject: `SLA approaching — ${caseRef}`,
    html: `
      <p>The SLA deadline for case <strong>${caseRef}</strong> is approaching.</p>
      <ul>
        <li><strong>Current Status:</strong> ${currentStatus}</li>
        <li><strong>SLA Deadline:</strong> ${new Date(deadline).toLocaleString('en-GB', { timeZone: 'Europe/London' })}</li>
      </ul>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case</a></p>
    `,
  });
}

async function sendFraudAlertToAdmin({ adminEmail, caseRef, caseId, flagType, matchedRef }) {
  return send({
    to: adminEmail,
    subject: `Fraud alert — ${caseRef}`,
    html: `
      <p>A potential fraud flag has been raised on case <strong>${caseRef}</strong>.</p>
      <ul>
        <li><strong>Flag Type:</strong> ${flagType}</li>
        ${matchedRef ? `<li><strong>Matched Case:</strong> ${matchedRef}</li>` : ''}
      </ul>
      <p>Please review and take action.</p>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">Review case</a></p>
    `,
  });
}

async function sendMoreInfoReceivedToHandler({ handlerEmail, caseRef, caseId, introducerName }) {
  return send({
    to: handlerEmail,
    subject: `New information received — ${caseRef}`,
    html: `
      <p>The introducer <strong>${introducerName}</strong> has submitted a reply on case <strong>${caseRef}</strong>.</p>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case</a></p>
    `,
  });
}

async function sendTriageFailedToHandlerAndAdmin({ handlerEmail, caseRef, caseId, errorDetail }) {
  const emails = [process.env.ADMIN_ALERT_EMAIL];
  if (handlerEmail && handlerEmail !== process.env.ADMIN_ALERT_EMAIL) emails.push(handlerEmail);
  return Promise.allSettled(emails.map(to => send({
    to,
    subject: `ALERT — Triage instruction failed — ${caseRef}`,
    html: `
      <p>The triage instruction for case <strong>${caseRef}</strong> failed to send to SEP.</p>
      <p><strong>Error:</strong> ${errorDetail}</p>
      <p>Please retry from the case view.</p>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case</a></p>
    `,
  })));
}

async function sendApiPushFailedToHandlerAndAdmin({ handlerEmail, caseRef, caseId, firmName, retryCount, errorDetail }) {
  const emails = [process.env.ADMIN_ALERT_EMAIL];
  if (handlerEmail && handlerEmail !== process.env.ADMIN_ALERT_EMAIL) emails.push(handlerEmail);
  return Promise.allSettled(emails.map(to => send({
    to,
    subject: `ALERT — Dispatch failed — ${caseRef}`,
    html: `
      <p>The API push for case <strong>${caseRef}</strong> to <strong>${firmName}</strong> failed permanently after ${retryCount} attempts.</p>
      <p><strong>Error:</strong> ${errorDetail}</p>
      <p>Please re-dispatch manually from the case view.</p>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case</a></p>
    `,
  })));
}

async function sendPackExpiredUndownloadedAlert({ handlerEmail, caseRef, caseId, firmName }) {
  const emails = [process.env.ADMIN_ALERT_EMAIL];
  if (handlerEmail && handlerEmail !== process.env.ADMIN_ALERT_EMAIL) emails.push(handlerEmail);
  return Promise.allSettled(emails.map(to => send({
    to,
    subject: `ALERT — Pack link expired undownloaded — ${caseRef}`,
    html: `
      <p>The download link for case <strong>${caseRef}</strong> sent to <strong>${firmName}</strong> has expired without being downloaded.</p>
      <p>Please re-dispatch from the case view.</p>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case</a></p>
    `,
  })));
}

async function sendSLABreachedToHandlerAndAdmin({ handlerEmail, caseRef, caseId, currentStatus, deadline }) {
  const emails = [process.env.ADMIN_ALERT_EMAIL];
  if (handlerEmail && handlerEmail !== process.env.ADMIN_ALERT_EMAIL) emails.push(handlerEmail);
  return Promise.allSettled(emails.map(to => send({
    to,
    subject: `URGENT — SLA breached — ${caseRef}`,
    html: `
      <p>Case <strong>${caseRef}</strong> has breached its SLA deadline.</p>
      <ul>
        <li><strong>Current Status:</strong> ${currentStatus}</li>
        <li><strong>SLA Deadline:</strong> ${new Date(deadline).toLocaleString('en-GB', { timeZone: 'Europe/London' })}</li>
      </ul>
      <p><a href="${process.env.BASE_URL}/admin/cases/${caseId}">View case</a></p>
    `,
  })));
}

async function sendPaymentDueAlert({ adminEmail, paymentsCount, totalAmount, dueThisWeek }) {
  return send({
    to: adminEmail,
    subject: `Payment due — ${paymentsCount} payment${paymentsCount !== 1 ? 's' : ''} due this week`,
    html: `
      <p>${paymentsCount} introducer payment${paymentsCount !== 1 ? 's' : ''} are due this week totalling <strong>£${parseFloat(totalAmount).toFixed(2)}</strong>.</p>
      <table style="border-collapse:collapse;width:100%;font-size:13px">
        <thead><tr style="background:#f8fafc"><th style="padding:8px;text-align:left;border:1px solid #e2e8f0">Introducer</th><th style="padding:8px;text-align:left;border:1px solid #e2e8f0">Case</th><th style="padding:8px;text-align:left;border:1px solid #e2e8f0">Amount</th><th style="padding:8px;text-align:left;border:1px solid #e2e8f0">Due</th></tr></thead>
        <tbody>${dueThisWeek.map(p => `<tr><td style="padding:8px;border:1px solid #e2e8f0">${p.introducer_name}</td><td style="padding:8px;border:1px solid #e2e8f0">${p.reference}</td><td style="padding:8px;border:1px solid #e2e8f0">£${parseFloat(p.fee_amount).toFixed(2)}</td><td style="padding:8px;border:1px solid #e2e8f0">${new Date(p.due_date).toLocaleDateString('en-GB')}</td></tr>`).join('')}</tbody>
      </table>
      <p style="margin-top:16px"><a href="${process.env.BASE_URL}/admin/payments?status=due">View all due payments</a></p>
    `,
  });
}

async function sendClawbackNoticeToIntroducer({ introducerEmail, caseRef, caseId, feeAmount, reason }) {
  return send({
    to: introducerEmail,
    subject: `Payment clawback notice — ${caseRef}`,
    html: `
      <p>Dear Introducer,</p>
      <p>Please be advised that a payment clawback has been applied to case <strong>${caseRef}</strong>.</p>
      <ul>
        <li><strong>Fee amount:</strong> £${parseFloat(feeAmount || 0).toFixed(2)}</li>
        <li><strong>Reason:</strong> ${reason || 'Not specified'}</li>
      </ul>
      <p>Please log in to your introducer portal to view the updated payment record.</p>
      <p><a href="${process.env.BASE_URL}/portal/payments">View your payments</a></p>
      <p>If you have any questions please contact us at <a href="mailto:${process.env.ADMIN_ALERT_EMAIL}">${process.env.ADMIN_ALERT_EMAIL}</a>.</p>
    `,
  });
}

async function sendWebhookRetryFailedAlert({ caseRef, endpoint, attempts, errorDetail }) {
  return send({
    to: process.env.ADMIN_ALERT_EMAIL,
    subject: `SYSTEM ALERT — Webhook delivery failed`,
    html: `
      <p>A webhook delivery has failed permanently after ${attempts} attempts.</p>
      <ul>
        <li><strong>Case:</strong> ${caseRef || 'N/A'}</li>
        <li><strong>Endpoint:</strong> ${endpoint}</li>
        <li><strong>Error:</strong> ${errorDetail}</li>
      </ul>
      <p>Manual intervention is required.</p>
    `,
  });
}

module.exports = {
  send,
  sendCaseSubmittedToHandler,
  sendCaseAcceptedToIntroducer,
  sendCaseRejectedToIntroducer,
  sendMoreInfoRequestedToIntroducer,
  sendMoreInfoReceivedToHandler,
  sendTriageInstructedToHandler,
  sendTriageFailedToHandlerAndAdmin,
  sendTriageReportReceivedToHandler,
  sendDispatchedToSolicitor,
  sendPackDownloadedToHandler,
  sendPackExpiredUndownloadedAlert,
  sendApiPushFailedToHandlerAndAdmin,
  sendSLAApproachingToHandler,
  sendSLABreachedToHandlerAndAdmin,
  sendFraudAlertToAdmin,
  sendPaymentDueAlert,
  sendClawbackNoticeToIntroducer,
  sendWebhookRetryFailedAlert,
};

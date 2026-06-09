const { exec } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

function logoBase64() {
  const logoPath = path.join(__dirname, '../public/images/logo-black.png');
  if (!fs.existsSync(logoPath)) return null;
  return fs.readFileSync(logoPath).toString('base64');
}

function buildCoverHtml({ caseRef, clientName, propertyAddress, firmName, dispatchDate, documents }) {
  const logo = logoBase64();
  const logoTag = logo
    ? `<img src="data:image/png;base64,${logo}" alt="Systemize Solutions" class="logo">`
    : `<div class="logo-text">Systemize Solutions</div>`;

  const docRows = documents.map(d => `<tr><td>${d}</td></tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  body {
    font-family: Arial, Helvetica, sans-serif;
    font-size: 13px;
    color: #1e293b;
    margin: 0;
    padding: 0;
  }
  .page {
    padding: 48px 56px;
    max-width: 700px;
    margin: 0 auto;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    border-bottom: 3px solid #1e40af;
    padding-bottom: 20px;
    margin-bottom: 32px;
  }
  .logo { height: 48px; width: auto; }
  .logo-text { font-size: 22px; font-weight: 700; color: #1e40af; }
  .header-right { text-align: right; font-size: 12px; color: #64748b; }
  .header-right strong { display: block; font-size: 18px; color: #1e293b; font-weight: 700; letter-spacing: 1px; }
  h1 { font-size: 20px; font-weight: 700; margin: 0 0 24px; color: #0f172a; }
  .section { margin-bottom: 28px; }
  .section h2 { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #64748b; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; margin-bottom: 12px; }
  .detail-row { display: flex; margin-bottom: 8px; }
  .detail-label { width: 160px; font-weight: 600; color: #475569; flex-shrink: 0; }
  .detail-value { color: #1e293b; }
  table { width: 100%; border-collapse: collapse; }
  table th { background: #f1f5f9; text-align: left; padding: 8px 12px; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #64748b; }
  table td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; }
  .footer { margin-top: 48px; padding-top: 16px; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8; text-align: center; }
  .confidential { background: #fef3c7; border: 1px solid #f59e0b; border-radius: 4px; padding: 10px 14px; font-size: 12px; color: #92400e; margin-bottom: 28px; }
</style>
</head>
<body>
<div class="page">
  <div class="header">
    ${logoTag}
    <div class="header-right">
      <strong>CASE PACK</strong>
      Systemize Solutions Ltd<br>
      Introducer CRM Portal
    </div>
  </div>

  <div class="confidential">
    CONFIDENTIAL — This document and its contents are strictly confidential. It is intended solely for the named recipient solicitor firm and must not be disclosed to any third party without prior written consent from Systemize Solutions Ltd.
  </div>

  <h1>Case Pack — ${caseRef}</h1>

  <div class="section">
    <h2>Case Details</h2>
    <div class="detail-row"><span class="detail-label">Case Reference</span><span class="detail-value"><strong>${caseRef}</strong></span></div>
    <div class="detail-row"><span class="detail-label">Client Name</span><span class="detail-value">${clientName}</span></div>
    <div class="detail-row"><span class="detail-label">Property Address</span><span class="detail-value">${propertyAddress}</span></div>
    <div class="detail-row"><span class="detail-label">Dispatched To</span><span class="detail-value">${firmName}</span></div>
    <div class="detail-row"><span class="detail-label">Dispatch Date</span><span class="detail-value">${dispatchDate}</span></div>
  </div>

  <div class="section">
    <h2>Documents Included</h2>
    <table>
      <thead><tr><th>Document</th></tr></thead>
      <tbody>${docRows}</tbody>
    </table>
  </div>

  <div class="footer">
    Systemize Solutions Ltd &nbsp;|&nbsp; Generated ${dispatchDate} &nbsp;|&nbsp; ${caseRef}
  </div>
</div>
</body>
</html>`;
}

async function generateCoverPage({ caseRef, clientName, propertyAddress, firmName, documents }) {
  const dispatchDate = new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
  const html = buildCoverHtml({ caseRef, clientName, propertyAddress, firmName, dispatchDate, documents });

  const tmpDir = os.tmpdir();
  const htmlPath = path.join(tmpDir, `cover_${caseRef}_${Date.now()}.html`);
  const pdfPath = htmlPath.replace('.html', '.pdf');

  fs.writeFileSync(htmlPath, html, 'utf8');

  const timeout = (parseInt(process.env.LIBREOFFICE_CONVERSION_TIMEOUT_SECONDS) || 60) * 1000;
  const escapedHtml = htmlPath.replace(/"/g, '\\"');
  const escapedDir = tmpDir.replace(/"/g, '\\"');

  await new Promise((resolve, reject) => {
    exec(
      `soffice --headless --norestore --convert-to pdf "${escapedHtml}" --outdir "${escapedDir}"`,
      { timeout },
      (err) => {
        fs.rmSync(htmlPath, { force: true });
        if (err) return reject(new Error(`Cover page PDF conversion failed: ${err.message}`));
        if (!fs.existsSync(pdfPath)) return reject(new Error('Cover page PDF not found after conversion'));
        resolve();
      }
    );
  });

  return pdfPath;
}

module.exports = { generateCoverPage };

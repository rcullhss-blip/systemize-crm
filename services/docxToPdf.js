const { exec } = require('child_process');
const path = require('path');
const fs = require('fs');

async function convertDocxToPdf(docxPath) {
  const outputDir = path.dirname(docxPath);
  const timeout = (parseInt(process.env.LIBREOFFICE_CONVERSION_TIMEOUT_SECONDS) || 60) * 1000;

  return new Promise((resolve, reject) => {
    const escapedDocx = docxPath.replace(/"/g, '\\"');
    const escapedDir = outputDir.replace(/"/g, '\\"');
    const cmd = `soffice --headless --norestore --convert-to pdf "${escapedDocx}" --outdir "${escapedDir}"`;

    exec(cmd, { timeout }, (error, stdout, stderr) => {
      if (error) {
        return reject(new Error(`PDF conversion failed: ${error.message}`));
      }

      const pdfPath = docxPath.replace(/\.docx$/i, '.pdf');
      if (!fs.existsSync(pdfPath)) {
        return reject(new Error(`PDF conversion completed but output file not found at ${pdfPath}`));
      }

      resolve(pdfPath);
    });
  });
}

module.exports = { convertDocxToPdf };

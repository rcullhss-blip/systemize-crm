const sharp = require('sharp');

async function generatePHash(filePath) {
  const { data } = await sharp(filePath)
    .resize(32, 32, { fit: 'fill', kernel: 'mitchell' })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const pixels = Array.from(data);
  const mean = pixels.reduce((a, b) => a + b, 0) / pixels.length;
  const hash = pixels.map(p => (p >= mean ? '1' : '0')).join('');
  return hash;
}

module.exports = { generatePHash };

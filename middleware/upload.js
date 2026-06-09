const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const ALLOWED_MIME_TYPES = {
  photo: ['image/jpeg', 'image/png', 'image/heic', 'image/heif'],
  video: ['video/mp4', 'video/quicktime'],
  document: [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
  ],
};

const ALL_ALLOWED = [...new Set([
  ...ALLOWED_MIME_TYPES.photo,
  ...ALLOWED_MIME_TYPES.video,
  ...ALLOWED_MIME_TYPES.document,
])];

const MAX_FILE_SIZE = (parseInt(process.env.MAX_UPLOAD_SIZE_MB) || 50) * 1024 * 1024;

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const caseRef = req.params.caseRef || req.body.case_reference || 'temp';
    const uploadDir = path.join(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'), caseRef, 'photos');
    fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const unique = crypto.randomBytes(16).toString('hex');
    cb(null, `${unique}${ext}`);
  },
});

const fileFilter = (req, file, cb) => {
  if (!ALL_ALLOWED.includes(file.mimetype)) {
    return cb(new Error(`File type not allowed: ${file.mimetype}`), false);
  }
  cb(null, true);
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: MAX_FILE_SIZE },
});

module.exports = { upload };

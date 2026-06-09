require('dotenv').config();
const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const path = require('path');
const fs = require('fs');

const logger = require('./services/logger');
const { pool } = require('./db/db');

// Ensure required directories exist (important on Railway fresh deploys)
fs.mkdirSync(path.join(__dirname, 'logs'), { recursive: true });
fs.mkdirSync(process.env.UPLOAD_DIR || path.join(__dirname, 'uploads'), { recursive: true });
fs.mkdirSync(process.env.PACK_DIR || path.join(__dirname, 'case-packs'), { recursive: true });

const app = express();

// Trust proxy (for Nginx / load balancer)
app.set('trust proxy', 1);

// View engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Body parsers (skip for webhook routes — they set their own)
app.use((req, res, next) => {
  if (req.path === '/api/webhooks/sep-triage') return next();
  express.json({ limit: '10mb' })(req, res, next);
});
app.use((req, res, next) => {
  if (req.path === '/api/webhooks/sep-triage') return next();
  express.urlencoded({ extended: true, limit: '10mb' })(req, res, next);
});

// Static files
app.use('/static', express.static(path.join(__dirname, 'public')));

// Session
app.use(session({
  store: new pgSession({
    pool,
    tableName: 'user_sessions',
    createTableIfMissing: true,
  }),
  secret: process.env.SESSION_SECRET || 'change-this-in-production',
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 60 * 60 * 1000, // 60 minutes rolling
  },
}));

// Request logging middleware
app.use((req, res, next) => {
  logger.debug(`${req.method} ${req.path}`, { ip: req.ip, userId: req.session.userId });
  next();
});

// HTTPS redirect in production
if (process.env.NODE_ENV === 'production') {
  app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] !== 'https') {
      return res.redirect(301, `https://${req.headers.host}${req.url}`);
    }
    next();
  });
}

// Routes
const authRoutes = require('./routes/auth');
const adminRoutes = require('./routes/admin');
const casesRoutes = require('./routes/cases');
const introducerRoutes = require('./routes/introducer');
const sepTriageRoutes = require('./routes/sepTriage');
const dispatchRoutes = require('./routes/dispatch');
const adminFirmsRoutes = require('./routes/adminFirms');
const paymentsRoutes = require('./routes/payments');
const gdprRoutes = require('./routes/gdpr');

app.use('/', authRoutes);
app.use('/portal', introducerRoutes);
app.use('/admin', adminRoutes);
app.use('/admin/cases', casesRoutes);
app.use('/admin/firms', adminFirmsRoutes);
app.use('/admin/payments', paymentsRoutes);
app.use('/admin/gdpr', gdprRoutes);
app.use('/admin/triage', sepTriageRoutes);
app.use('/admin/dispatch', dispatchRoutes);

// Public pack download endpoint
app.use('/pack', dispatchRoutes);

// SEP webhook
app.use('/api/webhooks/sep-triage', sepTriageRoutes);

// Root redirect
app.get('/', (req, res) => {
  if (req.session && req.session.userId) {
    if (req.session.role === 'introducer') return res.redirect('/portal');
    return res.redirect('/admin');
  }
  res.redirect('/login');
});

// 404
app.use((req, res) => {
  res.status(404).render('error', { message: 'Page not found.' });
});

// Error handler
app.use((err, req, res, next) => {
  logger.error('Unhandled error', { error: err.message, stack: err.stack, path: req.path });
  if (res.headersSent) return next(err);
  res.status(500).render('error', { message: 'An unexpected error occurred.' });
});

// Start background jobs
const sepPoller = require('./services/sepStatusPoller');
const slaMonitor = require('./jobs/slaMonitor');
const packExpiry = require('./jobs/packExpiry');
const paymentDue = require('./jobs/paymentDue');

if (process.env.NODE_ENV !== 'test') {
  sepPoller.start();
  slaMonitor.start();
  packExpiry.start();
  paymentDue.start();
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  logger.info(`Systemize Solutions CRM running on port ${PORT} (${process.env.NODE_ENV || 'development'})`);
});

module.exports = app;

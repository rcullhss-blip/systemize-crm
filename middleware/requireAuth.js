function requireAuth(req, res, next) {
  if (!req.session || !req.session.userId) {
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login?timeout=1');
  }
  next();
}

function requireIntroducerAuth(req, res, next) {
  if (!req.session || !req.session.userId || req.session.role !== 'introducer') {
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    return res.redirect('/portal/login');
  }
  next();
}

function requireStaffAuth(req, res, next) {
  if (!req.session || !req.session.userId) {
    const wantsJson = req.path.startsWith('/api/') || req.headers.accept?.includes('application/json') || req.method !== 'GET';
    if (wantsJson) return res.status(401).json({ error: 'Authentication required' });
    req.session.returnTo = req.originalUrl;
    return res.redirect('/login?timeout=1');
  }
  if (req.session.role === 'introducer') {
    return res.redirect('/portal');
  }
  next();
}

module.exports = { requireAuth, requireIntroducerAuth, requireStaffAuth };

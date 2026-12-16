// HTTP security headers, CSP, and origin checks.

// Every third-party origin the pages load from or talk to. Keep in sync
// with public/*.html (scripts/check-csp-origins.cjs verifies it).
const CSP_SOURCES = {
  script: ['https://cdn.jsdelivr.net', 'https://cdnjs.cloudflare.com'],
  style: ['https://fonts.googleapis.com', 'https://cdn.jsdelivr.net'],
  font: ['https://fonts.gstatic.com', 'data:'],
  connect: [
    'https://*.supabase.co', 'wss://*.supabase.co',
    'https://api.elevenlabs.io', 'wss://api.elevenlabs.io',
    'https://*.elevenlabs.io', 'wss://*.elevenlabs.io', 'wss://*.livekit.cloud', 'https://*.livekit.cloud',
    'https://api.deepgram.com', 'wss://api.deepgram.com',
    'https://cdn.jsdelivr.net',
  ],
  media: ['blob:', 'data:', 'mediastream:'],
  img: ['data:', 'blob:'],
};

function buildCsp({ reportUri } = {}) {
  const d = [
    "default-src 'self'",
    // 'unsafe-inline' stays until the ~190 inline event handlers in
    // index.html move to addEventListener; see docs/SECURITY.md.
    `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' ${CSP_SOURCES.script.join(' ')}`,
    `style-src 'self' 'unsafe-inline' ${CSP_SOURCES.style.join(' ')}`,
    `font-src 'self' ${CSP_SOURCES.font.join(' ')}`,
    `img-src 'self' ${CSP_SOURCES.img.join(' ')}`,
    `media-src 'self' ${CSP_SOURCES.media.join(' ')}`,
    `connect-src 'self' ${CSP_SOURCES.connect.join(' ')}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];
  if (reportUri) d.push(`report-uri ${reportUri}`);
  return d.join('; ');
}

function securityHeaders(cfg) {
  const csp = buildCsp({ reportUri: '/api/csp-report' });
  const cspHeader = cfg.security.cspMode === 'enforce' ? 'Content-Security-Policy'
    : cfg.security.cspMode === 'report-only' ? 'Content-Security-Policy-Report-Only' : null;
  return (req, res, next) => {
    res.removeHeader('X-Powered-By');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(self), geolocation=(), payment=(), usb=()');
    if (cfg.production) res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    if (cspHeader) res.setHeader(cspHeader, csp);
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  };
}

// CORS for an allow-list, plus a cross-site write guard. Requests without
// an Origin header (same-origin navigations, native clients, curl) pass;
// a browser request from an origin that is neither this host nor on the
// allow-list gets no CORS headers, and state-changing API calls from it are
// refused outright so another site cannot spend this server's AI budget.
function originGuard(cfg) {
  const allowed = new Set(cfg.allowedOrigins);
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next();
    let sameHost = false;
    try { sameHost = new URL(origin).host === req.headers.host; } catch { /* malformed origin */ }
    const ok = sameHost || allowed.has(origin);
    if (ok) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Client-Build, X-Request-Id, Idempotency-Key');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.method === 'OPTIONS') return res.status(204).end();
      return next();
    }
    if (req.method === 'OPTIONS') return res.status(403).end();
    if (req.path.startsWith('/api/') && !['GET', 'HEAD'].includes(req.method)) {
      req.log?.warn('cross_origin_refused', { path: req.path });
      return res.status(403).json({ error: 'Cross-origin request refused.', code: 'origin_not_allowed' });
    }
    return next();
  };
}

module.exports = { securityHeaders, originGuard, buildCsp, CSP_SOURCES };

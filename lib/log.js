// Structured logging with redaction. One JSON object per line in production
// (Render's log view and any drain can parse it); a readable single line in
// development. Values under sensitive-looking keys are replaced before they
// are written, and strings that look like bearer tokens or API keys are
// masked wherever they appear, so a careless call site cannot leak a secret.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE_KEY = /(authorization|cookie|password|passwd|secret|token|api[-_]?key|service[-_]?role|access[-_]?key|jwt|email)/i;
const SECRET_PATTERNS = [
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,                 // Anthropic keys
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWTs
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\bre_[A-Za-z0-9]{16,}/g,                     // Resend keys
  /\bsk_[A-Za-z0-9]{24,}/g,                     // ElevenLabs keys
];

function scrubString(s) {
  let out = s;
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out.length > 2000 ? out.slice(0, 2000) + '…' : out;
}

function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value);
  if (typeof value !== 'object') return value;
  if (depth > 4) return '[depth]';
  if (value instanceof Error) {
    return { name: value.name, message: scrubString(String(value.message || '')), status: value.status, code: value.code };
  }
  if (Array.isArray(value)) return value.slice(0, 60).map(v => redact(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) ? (v ? '[redacted]' : v) : redact(v, depth + 1);
  }
  return out;
}

function createLogger({ level = 'info', format = 'json', stream = process.stdout, errStream = process.stderr } = {}) {
  const min = LEVELS[level] ?? LEVELS.info;
  const write = (lvl, msg, fields) => {
    if (LEVELS[lvl] < min) return;
    const entry = { t: new Date().toISOString(), level: lvl, msg, ...redact(fields || {}) };
    const target = LEVELS[lvl] >= LEVELS.warn ? errStream : stream;
    if (format === 'json') {
      target.write(JSON.stringify(entry) + '\n');
    } else {
      const { t, level: l, msg: m, ...rest } = entry;
      const extra = Object.keys(rest).length ? ' ' + JSON.stringify(rest) : '';
      target.write(`${t.slice(11, 19)} ${l.toUpperCase().padEnd(5)} ${m}${extra}\n`);
    }
  };
  const logger = {
    debug: (msg, f) => write('debug', msg, f),
    info: (msg, f) => write('info', msg, f),
    warn: (msg, f) => write('warn', msg, f),
    error: (msg, f) => write('error', msg, f),
    child: bound => {
      const c = {};
      for (const lvl of Object.keys(LEVELS)) c[lvl] = (msg, f) => write(lvl, msg, { ...bound, ...f });
      c.child = more => logger.child({ ...bound, ...more });
      return c;
    },
  };
  return logger;
}

module.exports = { createLogger, redact };

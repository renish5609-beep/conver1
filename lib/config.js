// Central, validated runtime configuration. Every environment variable the
// server reads is parsed here, once, so routes never touch process.env and
// the full set is documented in one place (.env.example mirrors this file).
// Secrets are kept as values only long enough to hand them to their client;
// describe() reports presence and shape, never content.

const int = (name, def, { min = -Infinity, max = Infinity } = {}) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) throw new Error(`${name} must be an integer (got "${raw}")`);
  return Math.min(max, Math.max(min, n));
};
const str = (name, def = '') => {
  const raw = process.env[name];
  return raw === undefined ? def : String(raw).trim();
};
const bool = (name, def) => {
  const raw = str(name);
  if (!raw) return def;
  if (/^(1|true|yes|on)$/i.test(raw)) return true;
  if (/^(0|false|no|off)$/i.test(raw)) return false;
  throw new Error(`${name} must be true or false (got "${raw}")`);
};
const oneOf = (name, allowed, def) => {
  const raw = str(name, def);
  if (!allowed.includes(raw)) throw new Error(`${name} must be one of ${allowed.join(', ')} (got "${raw}")`);
  return raw;
};
const list = (name, def = []) => {
  const raw = str(name);
  return raw ? raw.split(',').map(s => s.trim()).filter(Boolean) : def;
};
const stripSlash = s => s.replace(/\/+$/, '');

function load() {
  const nodeEnv = str('NODE_ENV', 'development');
  const production = nodeEnv === 'production';
  const port = int('PORT', 3000, { min: 1, max: 65535 });

  const appOrigin = stripSlash(str('APP_ORIGIN', production ? 'https://conver.services' : `http://localhost:${port}`));
  let appUrl;
  try { appUrl = new URL(appOrigin); } catch { throw new Error(`APP_ORIGIN must be an absolute URL (got "${appOrigin}")`); }
  const wwwVariant = appUrl.hostname.startsWith('www.') ? null : `${appUrl.protocol}//www.${appUrl.host}`;
  const allowedOrigins = [...new Set([appOrigin, ...(production && wwwVariant ? [wwwVariant] : []), ...list('ALLOWED_ORIGINS')])];

  const wsDefault = `${appUrl.protocol === 'https:' ? 'wss' : 'ws'}://${appUrl.host}/speech-engine/ws/`;

  const legacyHops = str('RATE_LIMIT_TRUSTED_HOPS');
  return {
    nodeEnv,
    production,
    port,
    appOrigin,
    allowedOrigins,

    log: {
      level: oneOf('LOG_LEVEL', ['debug', 'info', 'warn', 'error'], 'info'),
      format: oneOf('LOG_FORMAT', ['json', 'pretty'], production ? 'json' : 'pretty'),
    },

    security: {
      cspMode: oneOf('CSP_MODE', ['report-only', 'enforce', 'off'], 'report-only'),
      metricsToken: str('METRICS_TOKEN'),
    },

    clientIp: {
      // How many reverse proxies append to X-Forwarded-For in front of this
      // process. 0 = unknown: the server then uses the right-most entry
      // (appended by the nearest proxy, never by the client) and logs the
      // header shape once so the real depth can be confirmed and set.
      trustedHops: int('TRUSTED_PROXY_HOPS', legacyHops ? int('RATE_LIMIT_TRUSTED_HOPS', 0, { min: 0, max: 5 }) : 0, { min: 0, max: 5 }),
      // A header that an edge proxy overwrites on every request (for example
      // true-client-ip behind Cloudflare). Only honoured when set explicitly.
      header: str('CLIENT_IP_HEADER').toLowerCase(),
    },

    supabase: {
      url: str('SUPABASE_URL'),
      anonKey: str('SUPABASE_ANON_KEY'),
      serviceRoleKey: str('SUPABASE_SERVICE_ROLE_KEY'),
      // Where Supabase sends people back after email confirmation and
      // password-reset links. Must also be listed under Auth → URL
      // Configuration → Redirect URLs in the Supabase dashboard.
      authRedirectUrl: str('AUTH_REDIRECT_URL', `${appOrigin}/app`),
    },

    anthropic: {
      apiKey: str('ANTHROPIC_API_KEY'),
      baseURL: str('ANTHROPIC_BASE_URL'), // tests point this at a local fake
      model: str('ANTHROPIC_MODEL', 'claude-opus-5-5'),
      voiceModel: str('ANTHROPIC_VOICE_MODEL', str('ANTHROPIC_MODEL', 'claude-opus-5-5')),
      effort: oneOf('ANTHROPIC_EFFORT', ['low', 'medium', 'high', 'xhigh', 'max'], 'medium'),
      voiceEffort: oneOf('ANTHROPIC_VOICE_EFFORT', ['low', 'medium', 'high', 'xhigh', 'max'], 'low'),
      fallbacks: bool('ANTHROPIC_FALLBACKS', true),
      timeoutMs: int('AI_TIMEOUT_MS', 25_000, { min: 1_000, max: 120_000 }),
      voiceTimeoutMs: int('AI_VOICE_TIMEOUT_MS', 20_000, { min: 1_000, max: 120_000 }),
      maxRetries: int('AI_MAX_RETRIES', 2, { min: 0, max: 5 }),
      // Headroom added to the client's requested output size: on current
      // models thinking tokens count toward max_tokens.
      thinkingHeadroom: int('AI_THINKING_HEADROOM_TOKENS', 4_000, { min: 0, max: 32_000 }),
      // 0 = no cap. Counted in-process (input + output tokens) per UTC day.
      dailyTokenBudget: int('AI_DAILY_TOKEN_BUDGET', 0, { min: 0 }),
    },

    elevenlabs: {
      apiKey: str('ELEVENLABS_API_KEY'),
      timeoutMs: int('ELEVENLABS_TIMEOUT_MS', 15_000, { min: 1_000, max: 120_000 }),
    },

    speechEngine: {
      // off      — never touch Speech Engine resources; voice modes report unavailable
      // discover — list existing resources by name and attach (default; never creates)
      // Creating resources is a separate, explicit step:
      //   node scripts/provision-speech-engines.cjs --apply
      mode: oneOf('SPEECH_ENGINE_MODE', ['off', 'discover'], 'discover'),
      namespace: str('SPEECH_ENGINE_NAMESPACE', 'Conver Speech Engine'),
      wsBase: str('SPEECH_ENGINE_WS_BASE', wsDefault).replace(/\/?$/, '/'),
      sessionTtlMs: int('SPEECH_SESSION_TTL_MINUTES', 30, { min: 1, max: 240 }) * 60_000,
      maxSessionMs: int('VOICE_SESSION_MAX_MINUTES', 20, { min: 1, max: 120 }) * 60_000,
      guestMaxSessionMs: int('GUEST_VOICE_MAX_MINUTES', 5, { min: 1, max: 30 }) * 60_000,
    },

    deepgram: {
      apiKey: str('DEEPGRAM_API_KEY'),
      projectId: str('DEEPGRAM_PROJECT_ID'),
      tokenTtlSeconds: int('DEEPGRAM_TOKEN_TTL_SECONDS', 900, { min: 60, max: 3600 }),
    },

    resend: {
      apiKey: str('RESEND_API_KEY'),
      from: str('CONTACT_FROM_EMAIL', 'Conver <onboarding@resend.dev>'),
      to: str('CONTACT_TO_EMAIL', 'appconver@gmail.com'),
    },

    limits: {
      chatPerMinute: int('CHAT_RATE_PER_MINUTE', 40, { min: 1 }),
      speakPerMinute: int('SPEAK_RATE_PER_MINUTE', 60, { min: 1 }),
      authPer15Min: int('AUTH_RATE_PER_15_MINUTES', 20, { min: 1 }),
      contactPerHour: int('CONTACT_RATE_PER_HOUR', 5, { min: 1 }),
      tokenPerMinute: int('VOICE_TOKEN_RATE_PER_MINUTE', 10, { min: 1 }),
      guestChatPerDay: int('GUEST_CHAT_PER_DAY', 200, { min: 1 }),
      guestVoicePerDay: int('GUEST_VOICE_SESSIONS_PER_DAY', 3, { min: 0 }),
      userVoicePerDay: int('USER_VOICE_SESSIONS_PER_DAY', 40, { min: 0 }),
      guestVisitPerHour: int('GUEST_VISIT_RATE_PER_HOUR', 30, { min: 1 }),
    },

    shutdownGraceMs: int('SHUTDOWN_GRACE_MS', 10_000, { min: 0, max: 60_000 }),
  };
}

// Presence/shape only. Safe to log and to show in diagnostics.
function describe(cfg) {
  const secret = v => (v ? `set (${v.length} chars)` : 'not set');
  let supabaseHost = 'not set';
  try { if (cfg.supabase.url) supabaseHost = new URL(cfg.supabase.url).host; } catch { supabaseHost = 'malformed'; }
  return {
    NODE_ENV: cfg.nodeEnv,
    PORT: cfg.port,
    APP_ORIGIN: cfg.appOrigin,
    ALLOWED_ORIGINS: cfg.allowedOrigins.join(', '),
    LOG: `${cfg.log.level}/${cfg.log.format}`,
    CSP_MODE: cfg.security.cspMode,
    METRICS_TOKEN: secret(cfg.security.metricsToken),
    TRUSTED_PROXY_HOPS: cfg.clientIp.trustedHops || 'unset (right-most X-Forwarded-For entry)',
    CLIENT_IP_HEADER: cfg.clientIp.header || 'unset',
    SUPABASE_URL: supabaseHost,
    SUPABASE_ANON_KEY: secret(cfg.supabase.anonKey),
    SUPABASE_SERVICE_ROLE_KEY: secret(cfg.supabase.serviceRoleKey),
    AUTH_REDIRECT_URL: cfg.supabase.authRedirectUrl,
    ANTHROPIC_API_KEY: secret(cfg.anthropic.apiKey),
    ANTHROPIC_BASE_URL: cfg.anthropic.baseURL || 'default',
    ANTHROPIC_MODEL: `${cfg.anthropic.model} (effort ${cfg.anthropic.effort})`,
    ANTHROPIC_VOICE_MODEL: `${cfg.anthropic.voiceModel} (effort ${cfg.anthropic.voiceEffort})`,
    ANTHROPIC_FALLBACKS: cfg.anthropic.fallbacks,
    AI_DAILY_TOKEN_BUDGET: cfg.anthropic.dailyTokenBudget || 'unlimited',
    ELEVENLABS_API_KEY: secret(cfg.elevenlabs.apiKey),
    SPEECH_ENGINE_MODE: cfg.speechEngine.mode,
    SPEECH_ENGINE_NAMESPACE: cfg.speechEngine.namespace,
    SPEECH_ENGINE_WS_BASE: cfg.speechEngine.wsBase,
    DEEPGRAM_API_KEY: secret(cfg.deepgram.apiKey),
    RESEND_API_KEY: secret(cfg.resend.apiKey),
    CONTACT_FROM_EMAIL: cfg.resend.from,
  };
}

// Problems worth refusing to start over vs. ones worth a loud warning.
function validate(cfg) {
  const errors = [];
  const warnings = [];
  const sb = cfg.supabase;
  if (sb.url) {
    try {
      const u = new URL(sb.url);
      if (u.protocol !== 'https:' && cfg.production) errors.push('SUPABASE_URL must use https in production');
    } catch { errors.push('SUPABASE_URL is not a valid URL'); }
    if (!sb.serviceRoleKey && !sb.anonKey) warnings.push('SUPABASE_URL is set without SUPABASE_SERVICE_ROLE_KEY: account routes stay disabled');
    if (!sb.serviceRoleKey && sb.anonKey) warnings.push('Only SUPABASE_ANON_KEY is set: server writes depend on RLS allowing them, and account deletion is unavailable');
  }
  if (cfg.production) {
    if (!cfg.anthropic.apiKey) warnings.push('ANTHROPIC_API_KEY is not set: AI feedback is unavailable');
    if (/onboarding@resend\.dev/.test(cfg.resend.from)) warnings.push('CONTACT_FROM_EMAIL is the Resend sandbox sender: mail only reaches the Resend account owner');
    if (!cfg.clientIp.trustedHops && !cfg.clientIp.header) warnings.push('TRUSTED_PROXY_HOPS is unset: rate limits key on the nearest proxy hop; confirm the depth from the client_ip_shape log line');
    if (cfg.appOrigin.startsWith('http://')) errors.push('APP_ORIGIN must be https in production');
  }
  if (!/^wss?:\/\//.test(cfg.speechEngine.wsBase)) errors.push('SPEECH_ENGINE_WS_BASE must start with ws:// or wss://');
  return { errors, warnings };
}

module.exports = { load, describe, validate };

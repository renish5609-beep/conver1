// ElevenLabs Speech Engine wiring: which voices exist, how they are found,
// and how ElevenLabs' WebSocket connections are attached to this server.
//
// Safety model (see docs/SPEECH_ENGINE.md):
//   - The server never creates, updates or deletes Speech Engine resources.
//     Creation is a separate, explicit, dry-run-by-default script:
//       node scripts/provision-speech-engines.cjs            (read-only plan)
//       node scripts/provision-speech-engines.cjs --apply    (creates missing)
//   - Discovery runs after the HTTP server is listening, in the background,
//     with bounded retries. A failed listing leaves voice modes unavailable;
//     it never falls through to "create everything".
//   - Names are namespaced (SPEECH_ENGINE_NAMESPACE) so staging can own its
//     own engines instead of attaching to production's.
//   - Attaching needs no API call: the SDK verifies every inbound
//     WebSocket's signed JWT (X-Elevenlabs-Speech-Engine-Authorization)
//     against the API key, so only ElevenLabs can open a session here.

// ── Voice catalogue (single source of truth for keys and voice ids) ─────────
const COACH_VOICES = {
  Blaze: '6OzrBCQf8cjERkYgzSg8',
  Echo: 'Qggl4b0xRMiqOwhPtVWT',
  Sage: 'gx4234VtGf2pDCbrbUA8',
  Nova: 'BZgkqPqms7Kj9ulSkVzn',
  Rex: 'F2dJXHYSktFOVtCMu2w7',
  Luna: 'pjcYQlDFKMbcOUp6F5GD',
};
const COLD_OPEN_FEMALE = ['4O1sYUnmtThcBoSBrri7', '6fZce9LFNG3iEITDfqZZ', 'CICpbs1ZGqlhQNbQmCUP', 'hod33eJyEU4TLqiYFttr', '8DzKSPdgEQPaK5vKG0Rs', 'yj30vwTGJxSHezdAGsv9'];
// tIb1FHpzlwSiTGg6JxF0 is labelled male in ElevenLabs' own voice metadata.
const COLD_OPEN_MALE = ['1t1EeRixsJrKbiF1zwM6', 'Gubgw9l4dtIoQA9YZHgx', 'hIreuBly94QFepU63yel', 'EitqXD7jgIy0K5Z1zGGp', 'Ib97zM6uFBc71OWgj75I', 'wAGzRVkxKEs8La0lmdrE', 'tIb1FHpzlwSiTGg6JxF0'];

const VOICE_DEFS = [
  ...Object.entries(COACH_VOICES).map(([key, voiceId]) => ({ key, voiceId })),
  ...COLD_OPEN_FEMALE.map((voiceId, i) => ({ key: `coldopen_cf${i + 1}`, voiceId })),
  ...COLD_OPEN_MALE.map((voiceId, i) => ({ key: `coldopen_cm${i + 1}`, voiceId })),
];
const VOICE_KEYS = new Set(VOICE_DEFS.map(d => d.key));

const TTS_DEFAULTS = {
  modelId: 'eleven_v3_conversational',
  expressiveMode: true,
  suggestedAudioTags: [
    { tag: 'warm', description: 'Genuine warmth when encouraging or acknowledging something well said' },
    { tag: 'curious', description: 'Real curiosity when asking a follow-up question' },
    { tag: 'thoughtful pause', description: 'A brief natural pause before a considered response' },
    { tag: 'direct', description: 'Firm, matter-of-fact delivery for blunt feedback' },
    { tag: 'encouraging', description: 'Light energy lift when the user does something well' },
  ],
  stability: 0.4,
  similarityBoost: 0.78,
  speed: 1,
};

const engineName = (namespace, key) => `${namespace} — ${key}`;
const wsPath = key => '/speech-engine/ws/' + key.toLowerCase();
const wsUrlFor = (wsBase, key) => wsBase + key.toLowerCase();

// Pages through every Speech Engine on the account. The API's `search`
// parameter does not filter server-side, so names are matched here.
async function listAll(el, { pageSize = 100, maxPages = 50 } = {}) {
  const all = [];
  let cursor;
  for (let page = 0; page < maxPages; page++) {
    const res = await el.speechEngine.list({ pageSize, cursor });
    all.push(...(res.speechEngines || []));
    if (!res.hasMore) return all;
    cursor = res.nextCursor;
    if (!cursor) throw new Error('Speech Engine list said hasMore but gave no cursor');
  }
  throw new Error(`Speech Engine list exceeded ${maxPages} pages`);
}

// Pure: match listed resources against the catalogue.
function plan(listed, namespace) {
  const byName = new Map();
  for (const e of listed) {
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name).push(e);
  }
  const found = {};
  const missing = [];
  const duplicates = [];
  for (const def of VOICE_DEFS) {
    const matches = (byName.get(engineName(namespace, def.key)) || [])
      .slice().sort((a, b) => (a.createdAtUnixSecs || 0) - (b.createdAtUnixSecs || 0));
    if (!matches.length) { missing.push(def.key); continue; }
    // Deterministic choice: the oldest resource with this name.
    found[def.key] = matches[0].speechEngineId;
    if (matches.length > 1) duplicates.push({ key: def.key, ids: matches.map(m => m.speechEngineId), createdAt: matches.map(m => m.createdAtUnixSecs) });
  }
  return { found, missing, duplicates };
}

function createSpeechEngines({ cfg, el, logger, sleep = ms => new Promise(r => setTimeout(r, ms)) }) {
  const se = cfg.speechEngine;
  const state = {
    mode: el ? se.mode : 'off',
    phase: el && se.mode !== 'off' ? 'pending' : 'disabled',
    engines: {},
    expected: VOICE_DEFS.length,
    missing: [],
    duplicates: [],
    attempts: 0,
    lastError: null,
    discoveredAt: null,
  };
  const attachments = [];
  let stopping = false;

  async function discover({ retries = 5, baseDelayMs = 2_000 } = {}) {
    if (state.phase === 'disabled') return state;
    state.phase = 'discovering';
    for (let attempt = 1; attempt <= retries + 1 && !stopping; attempt++) {
      state.attempts = attempt;
      try {
        const listed = await listAll(el);
        const p = plan(listed, se.namespace);
        state.engines = p.found;
        state.missing = p.missing;
        state.duplicates = p.duplicates;
        state.discoveredAt = new Date().toISOString();
        state.lastError = null;
        state.phase = p.missing.length === VOICE_DEFS.length ? 'unprovisioned' : p.missing.length ? 'degraded' : 'ready';
        logger.info('speech_engines_discovered', {
          namespace: se.namespace, found: Object.keys(p.found).length, expected: VOICE_DEFS.length,
          missing: p.missing, duplicate_names: p.duplicates.map(d => d.key),
        });
        if (p.duplicates.length) logger.warn('speech_engine_duplicates', { detail: p.duplicates, action: 'using the oldest of each; review with scripts/provision-speech-engines.cjs' });
        if (p.missing.length) logger.warn('speech_engines_missing', { missing: p.missing, action: 'nothing is created automatically; run scripts/provision-speech-engines.cjs' });
        return state;
      } catch (err) {
        state.lastError = { at: new Date().toISOString(), message: String(err?.message || err).slice(0, 200), status: err?.statusCode || err?.status || null };
        logger.warn('speech_engine_list_failed', { attempt, of: retries + 1, error: state.lastError.message, status: state.lastError.status });
        if (attempt <= retries) await sleep(Math.min(60_000, baseDelayMs * 2 ** (attempt - 1)));
      }
    }
    state.phase = 'failed';
    logger.error('speech_engines_unavailable', { reason: 'listing failed after retries; voice modes stay unavailable; no resources were created' });
    return state;
  }

  function attach(httpServer, handlerFor) {
    for (const [key, engineId] of Object.entries(state.engines)) {
      try {
        attachments.push(el.speechEngine.attach(engineId, httpServer, wsPath(key), handlerFor(key)));
      } catch (err) {
        logger.error('speech_engine_attach_failed', { key, error: err.message });
        delete state.engines[key];
      }
    }
    logger.info('speech_engines_attached', { count: attachments.length });
  }

  async function close() {
    stopping = true;
    await Promise.allSettled(attachments.map(a => a.close()));
    attachments.length = 0;
  }

  return {
    discover,
    attach,
    close,
    engineFor: key => state.engines[key] || null,
    status: () => ({
      mode: state.mode, phase: state.phase, namespace: se.namespace,
      available: Object.keys(state.engines).length, expected: state.expected,
      missing: state.missing, duplicates: state.duplicates.map(d => d.key),
      lastError: state.lastError, discoveredAt: state.discoveredAt,
    }),
  };
}

module.exports = {
  createSpeechEngines, plan, listAll, engineName, wsPath, wsUrlFor,
  VOICE_DEFS, VOICE_KEYS, COACH_VOICES, COLD_OPEN_FEMALE, COLD_OPEN_MALE, TTS_DEFAULTS,
};

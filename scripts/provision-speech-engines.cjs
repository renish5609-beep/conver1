// Speech Engine inventory and (explicit) provisioning.
//
// Read-only by default. It lists the account's Speech Engines, matches them
// against the voice catalogue in lib/speechEngines.js, and prints what
// exists, what is missing, what is duplicated and, with --check-drift, which
// engines point their WebSocket at a different server than this deployment.
//
//   node scripts/provision-speech-engines.cjs                    # plan only
//   node scripts/provision-speech-engines.cjs --check-drift      # + one GET per engine
//   node scripts/provision-speech-engines.cjs --created-on 2026-12-16   # incident review
//   node scripts/provision-speech-engines.cjs --apply --confirm "Conver Staging Speech Engine"
//
// --apply creates ONLY missing engines, and only when --confirm repeats the
// namespace exactly. It refuses to run if listing fails (never "create all"),
// re-lists immediately before each create so a concurrent run cannot cause a
// duplicate, continues past individual failures, and exits non-zero if any
// failed. It never updates or deletes anything; clean-up is done by hand in
// the ElevenLabs dashboard.
//
// Configuration comes from the same environment as the server:
// ELEVENLABS_API_KEY, SPEECH_ENGINE_NAMESPACE, SPEECH_ENGINE_WS_BASE (or
// APP_ORIGIN), VOICE_SESSION_MAX_MINUTES.
require('dotenv').config();
const { ElevenLabsClient } = require('@elevenlabs/elevenlabs-js');
const config = require('../lib/config');
const { VOICE_DEFS, TTS_DEFAULTS, listAll, plan, engineName, wsUrlFor } = require('../lib/speechEngines');

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

async function main() {
  const cfg = config.load();
  const ns = value('--namespace') || cfg.speechEngine.namespace;
  const wsBase = (value('--ws-base') || cfg.speechEngine.wsBase).replace(/\/?$/, '/');
  const apply = flag('--apply');
  if (!cfg.elevenlabs.apiKey) { console.error('ELEVENLABS_API_KEY is not set.'); return 1; }
  if (apply && value('--confirm') !== ns) {
    console.error(`Refusing to create: pass --confirm "${ns}" to confirm the namespace.`);
    return 1;
  }
  if (apply && !wsBase.startsWith('wss://') && !flag('--allow-insecure-ws')) {
    console.error(`Refusing to create engines pointing at ${wsBase}: ElevenLabs needs a public wss:// URL. Set SPEECH_ENGINE_WS_BASE or APP_ORIGIN.`);
    return 1;
  }
  const el = new ElevenLabsClient({ apiKey: cfg.elevenlabs.apiKey });

  let listed;
  try {
    listed = await listAll(el);
  } catch (err) {
    console.error(`Could not list Speech Engines (${err.statusCode || err.status || 'error'}): ${err.message}`);
    console.error('Nothing was created. Fix access and run again.');
    return 1;
  }

  console.log(`Namespace:   ${ns}`);
  console.log(`WebSocket:   ${wsBase}<key>`);
  console.log(`Account has ${listed.length} Speech Engine(s); catalogue expects ${VOICE_DEFS.length}.`);
  const p = plan(listed, ns);
  console.log(`Found:       ${Object.keys(p.found).length}`);
  console.log(`Missing:     ${p.missing.length ? p.missing.join(', ') : 'none'}`);
  if (p.duplicates.length) {
    console.log('Duplicates (the server uses the oldest of each):');
    for (const d of p.duplicates) {
      d.ids.forEach((id, i) => console.log(`  ${d.key.padEnd(14)} ${id}  created ${fmt(d.createdAt[i])}${i === 0 ? '  <- in use' : ''}`));
    }
  }

  const createdOn = value('--created-on');
  if (createdOn) {
    const day = listed.filter(e => fmt(e.createdAtUnixSecs).startsWith(createdOn));
    console.log(`\nCreated on ${createdOn} (UTC), any namespace: ${day.length}`);
    for (const e of day.sort((a, b) => a.createdAtUnixSecs - b.createdAtUnixSecs)) console.log(`  ${fmt(e.createdAtUnixSecs)}  ${e.speechEngineId}  ${e.name}`);
  }

  if (flag('--check-drift')) {
    console.log('\nWebSocket targets:');
    for (const [key, id] of Object.entries(p.found)) {
      try {
        const res = await el.speechEngine.get(id);
        const actual = res.config?.speechEngine?.wsUrl || res.speechEngine?.wsUrl || '(unknown)';
        const expected = wsUrlFor(wsBase, key);
        console.log(`  ${key.padEnd(14)} ${actual === expected ? 'ok   ' : 'DRIFT'} ${actual}${actual === expected ? '' : `  (expected ${expected})`}`);
      } catch (err) {
        console.log(`  ${key.padEnd(14)} could not read: ${err.message}`);
      }
    }
  }

  if (!apply) {
    if (p.missing.length) console.log(`\nDry run: ${p.missing.length} engine(s) would be created with --apply --confirm "${ns}".`);
    else console.log('\nNothing to create.');
    return 0;
  }

  let failed = 0;
  for (const key of p.missing) {
    const def = VOICE_DEFS.find(d => d.key === key);
    const name = engineName(ns, key);
    try {
      // Re-check right before creating: another run may have created it.
      const fresh = plan(await listAll(el), ns);
      if (fresh.found[key]) { console.log(`skip    ${key} (now exists)`); continue; }
      const created = await el.speechEngine.create({
        name,
        speechEngine: { wsUrl: wsUrlFor(wsBase, key) },
        tts: { voiceId: def.voiceId, ...TTS_DEFAULTS },
        conversation: { maxDurationSeconds: Math.round(cfg.speechEngine.maxSessionMs / 1000) },
        overrides: { firstMessage: true },
        tags: ['conver'],
      });
      console.log(`created ${key} -> ${created.speechEngineId || created.engineId}`);
    } catch (err) {
      failed++;
      console.error(`failed  ${key}: ${err.message}`);
    }
  }
  console.log(failed ? `\n${failed} engine(s) failed; re-run to retry only those.` : '\nDone.');
  return failed ? 2 : 0;
}

function fmt(secs) { return secs ? new Date(secs * 1000).toISOString().replace('.000', '') : 'unknown'; }

main().then(code => { process.exitCode = code; }, err => { console.error(err.message); process.exitCode = 1; });

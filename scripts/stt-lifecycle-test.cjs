// Deterministic lifecycle tests for ScribeSTT (issue #12: start/stop race).
// Extracts the real ScribeSTT object from public/index.html and runs it in a
// VM with controllable fakes for fetch, getUserMedia, WebSocket,
// MediaRecorder, the ElevenLabs Scribe SDK and Web Speech. Every async step
// is a deferred the test resolves explicitly, so interleavings are exact.
// Usage: node scripts/stt-lifecycle-test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { runner } = require('./fixtures/boot.cjs');

const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const start = html.indexOf('const ScribeSTT = {');
const end = html.indexOf('// End ScribeSTT manager');
assert.ok(start > 0 && end > start, 'ScribeSTT not found in index.html');
const SOURCE = html.slice(start, end).replace('const ScribeSTT =', 'globalThis.ScribeSTT =');

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const tick = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

function world({ deepgram = 'pending', scribe = 'pending' } = {}) {
  const w = { tracks: [], sockets: [], scribeConnections: [], fetches: [], recognitions: [], events: [] };
  const track = () => { const t = { stopped: false, stop() { this.stopped = true; } }; w.tracks.push(t); return t; };
  w.mic = [];
  w.tokenFetch = [];
  const ctx = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, setImmediate, Promise, JSON, URLSearchParams, Error, Uint8Array, Int16Array, btoa: s => Buffer.from(s, 'binary').toString('base64'),
    localStorage: { getItem: () => null },
    authToken: 'token-a',
    fetch: (url) => {
      w.fetches.push(url);
      if (url === '/api/deepgram-token') {
        if (deepgram === 'unavailable') return Promise.resolve({ ok: false, json: async () => ({}) });
        const d = deferred(); w.tokenFetch.push(d); return d.promise;
      }
      if (url === '/api/stt-token') return Promise.resolve({ ok: true, json: async () => ({ token: 'stt' }) });
      return Promise.reject(new Error('unexpected fetch ' + url));
    },
    navigator: { mediaDevices: { getUserMedia: () => { const d = deferred(); w.mic.push(d); return d.promise; } } },
    MediaRecorder: class { static isTypeSupported() { return true; } constructor() { this.state = 'inactive'; } start() { this.state = 'recording'; } stop() { this.state = 'inactive'; } },
    WebSocket: class {
      static OPEN = 1;
      constructor(url) { this.url = url; this.readyState = 0; this.closed = false; this.sent = []; w.sockets.push(this); }
      send(m) { this.sent.push(m); }
      close() { this.closed = true; this.readyState = 3; this.onclose && this.onclose(); }
      open() { this.readyState = 1; this.onopen && this.onopen(); }
    },
    window: {},
  };
  ctx.window.ElevenLabsClient = scribe === 'none' ? {} : {
    Scribe: {
      connect: () => {
        const d = deferred();
        const conn = { handlers: {}, closed: false, on(e, f) { this.handlers[e] = f; }, async close() { this.closed = true; } };
        w.scribeConnections.push({ d, conn });
        return d.promise;
      },
    },
  };
  ctx.webkitSpeechRecognition = class { constructor() { w.recognitions.push(this); this.started = false; this.stopped = false; } start() { this.started = true; } stop() { this.stopped = true; } };
  ctx.window.webkitSpeechRecognition = ctx.webkitSpeechRecognition;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx);
  const stt = ctx.ScribeSTT;
  stt.onStart = () => w.events.push('start');
  stt.onStop = () => w.events.push('stop');
  stt.onError = e => w.events.push('error:' + (e?.message || e));
  stt.onTranscript = t => w.events.push('transcript:' + t);
  stt.onAutoSubmit = t => w.events.push('submit:' + t);
  w.liveTracks = () => w.tracks.filter(t => !t.stopped).length;
  w.stream = () => ({ getTracks: () => [track()] });
  return { stt, w };
}

const { check, summary } = runner();

(async () => {
  await check('stop() during the Deepgram token fetch: the late token never opens the mic', async () => {
    const { stt, w } = world();
    const p = stt.start();
    await tick();
    assert.equal(stt.state, 'starting');
    await stt.stop();
    w.tokenFetch[0].resolve({ ok: true, json: async () => ({ key: 'dg' }) });
    await p;
    await tick();
    assert.equal(w.mic.length, 0, 'getUserMedia was called after stop');
    assert.equal(w.sockets.length, 0);
    assert.equal(stt.state, 'idle');
    assert.equal(stt.isListening, false);
    assert.ok(!w.events.includes('start'));
  });

  await check('stop() while getUserMedia is pending: the stream that arrives is released', async () => {
    const { stt, w } = world();
    const p = stt.start();
    await tick();
    w.tokenFetch[0].resolve({ ok: true, json: async () => ({ key: 'dg' }) });
    await tick();
    assert.equal(w.mic.length, 1);
    await stt.stop();
    w.mic[0].resolve(w.stream());
    await p;
    await tick();
    assert.equal(w.liveTracks(), 0, 'mic track left running');
    assert.equal(w.sockets.length, 0);
    assert.equal(stt.state, 'idle');
  });

  await check('stop() before the Deepgram socket opens: open is ignored, socket and mic released', async () => {
    const { stt, w } = world();
    const p = stt.start();
    await tick();
    w.tokenFetch[0].resolve({ ok: true, json: async () => ({ key: 'dg' }) });
    await tick();
    w.mic[0].resolve(w.stream());
    await tick();
    assert.equal(w.sockets.length, 1);
    await stt.stop();
    w.sockets[0].open();
    await p;
    await tick();
    assert.equal(w.sockets[0].closed, true);
    assert.equal(w.liveTracks(), 0);
    assert.ok(!w.events.includes('start'));
    assert.equal(stt.isListening, false);
  });

  await check('a normal Deepgram start reaches listening once and delivers transcripts', async () => {
    const { stt, w } = world();
    const p = stt.start();
    await tick();
    w.tokenFetch[0].resolve({ ok: true, json: async () => ({ key: 'dg' }) });
    await tick();
    w.mic[0].resolve(w.stream());
    await tick();
    w.sockets[0].open();
    await p;
    assert.equal(stt.state, 'listening');
    assert.deepEqual(w.events, ['start']);
    w.sockets[0].onmessage({ data: JSON.stringify({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'hello there' }] } }) });
    assert.ok(w.events.includes('transcript:hello there'));
    await stt.stop();
    assert.equal(w.liveTracks(), 0);
    assert.equal(w.events.filter(e => e === 'stop').length, 1);
  });

  await check('stop() is idempotent: one onStop, no errors on repeat', async () => {
    const { stt, w } = world({ deepgram: 'unavailable', scribe: 'pending' });
    const p = stt.start();
    await tick();
    w.scribeConnections[0].d.resolve(w.scribeConnections[0].conn);
    await p;
    assert.equal(stt.state, 'listening');
    await stt.stop();
    await stt.stop();
    await stt.stop();
    assert.equal(w.events.filter(e => e === 'stop').length, 1);
    assert.equal(w.scribeConnections[0].conn.closed, true);
  });

  await check('rapid start-stop-start: only the second session listens; the first connection is closed', async () => {
    const { stt, w } = world({ deepgram: 'unavailable' });
    const p1 = stt.start();
    await tick();
    await stt.stop();
    const p2 = stt.start();
    await tick();
    assert.equal(w.scribeConnections.length, 2);
    // Resolve in the "wrong" order: the newer connection first.
    w.scribeConnections[1].d.resolve(w.scribeConnections[1].conn);
    await p2;
    w.scribeConnections[0].d.resolve(w.scribeConnections[0].conn);
    await p1;
    await tick();
    assert.equal(w.scribeConnections[0].conn.closed, true, 'stale connection left open');
    assert.equal(w.scribeConnections[1].conn.closed, false);
    assert.equal(stt.connection, w.scribeConnections[1].conn);
    assert.equal(w.events.filter(e => e === 'start').length, 1);
    // Stale connection's transcripts are ignored; the live one's are not.
    w.events.length = 0;
    w.scribeConnections[0].conn.handlers.transcript?.({ type: 'committed_transcript', text: 'ghost' });
    w.scribeConnections[1].conn.handlers.transcript({ type: 'committed_transcript', text: 'real' });
    assert.deepEqual(w.events, ['transcript:real']);
    await stt.stop();
  });

  await check('a second start() while starting does not open a second connection', async () => {
    const { stt, w } = world({ deepgram: 'unavailable' });
    const p1 = stt.start();
    const p2 = stt.start();
    await tick();
    assert.equal(w.scribeConnections.length, 1);
    w.scribeConnections[0].d.resolve(w.scribeConnections[0].conn);
    await Promise.all([p1, p2]);
    assert.equal(w.events.filter(e => e === 'start').length, 1);
    await stt.stop();
  });

  await check('no auto-submit fires after stop(), even from a stale transcript', async () => {
    const { stt, w } = world({ deepgram: 'unavailable' });
    stt.autoSubmitDelay = 20;
    const p = stt.start();
    await tick();
    w.scribeConnections[0].d.resolve(w.scribeConnections[0].conn);
    await p;
    const handler = w.scribeConnections[0].conn.handlers.transcript;
    handler({ type: 'committed_transcript', text: 'half a thought' });
    await stt.stop();
    handler({ type: 'committed_transcript', text: 'late words' });
    await new Promise(r => setTimeout(r, 60));
    assert.ok(!w.events.some(e => e.startsWith('submit:')), w.events.join(' | '));
  });

  await check('Scribe failure falls back to Web Speech; stop() during fallback stops recognition once', async () => {
    const { stt, w } = world({ deepgram: 'unavailable' });
    const p = stt.start();
    await tick();
    w.scribeConnections[0].d.reject(new Error('connect failed'));
    await p;
    assert.equal(w.recognitions.length, 1);
    assert.equal(stt.state, 'listening');
    await stt.stop();
    assert.equal(w.recognitions[0].stopped, true);
    w.recognitions[0].onend?.();
    assert.equal(w.events.filter(e => e === 'stop').length, 1, 'stale onend reported a second stop');
  });

  await check('Web Speech ending on its own returns to idle so the next start() works', async () => {
    const { stt, w } = world({ deepgram: 'unavailable', scribe: 'pending' });
    const p = stt.start();
    await tick();
    w.scribeConnections[0].d.reject(new Error('connect failed'));
    await p;
    w.recognitions[0].onend();
    assert.equal(stt.state, 'idle');
    const p2 = stt.start();
    await tick();
    assert.equal(w.scribeConnections.length, 2, 'restart was refused');
    w.scribeConnections[1].d.resolve(w.scribeConnections[1].conn);
    await p2;
    await stt.stop();
  });

  summary('speech-recognition lifecycle');
})();

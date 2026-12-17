// Boots server.js in a child process with the test stubs preloaded and a
// fake Anthropic endpoint, on a free port. Shared by the API test suites.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const root = path.resolve(__dirname, '../..');

const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

async function boot(extraEnv = {}, { anthropicUrl } = {}) {
  const port = await freePort();
  const logFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'conver-api-')), 'calls.jsonl');
  fs.writeFileSync(logFile, '');
  const env = {
    PATH: process.env.PATH, PORT: String(port), STUB_LOG: logFile, LOG_FORMAT: 'json',
    AI_MAX_RETRIES: '0', ...(anthropicUrl ? { ANTHROPIC_BASE_URL: anthropicUrl } : {}), ...extraEnv,
  };
  const stdio = ['ignore', 'pipe', 'pipe'];
  // Windows kill() forcibly terminates Node. Exercise the same handler via test-only IPC.
  if (process.platform === 'win32') stdio.push('ipc');
  const child = spawn(process.execPath, ['-r', path.join(__dirname, 'server-stubs.cjs'), 'server.js'], { cwd: root, env, stdio });
  let output = '';
  let exited = null;
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (exited) throw new Error(`server exited (${JSON.stringify(exited)}):\n${output}`);
    try { await fetch(base + '/healthz'); break; } catch { await new Promise(r => setTimeout(r, 100)); }
    if (i === 99) throw new Error('server did not start:\n' + output);
  }
  const calls = () => fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  const clear = () => fs.writeFileSync(logFile, '');
  const req = async (method, url, { body, token, headers = {}, raw } = {}) => {
    if (method === 'GET' || method === 'HEAD') body = undefined;
    const h = { ...headers };
    if (body !== undefined || raw !== undefined) h['Content-Type'] = h['Content-Type'] || 'application/json';
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + url, { method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  const logs = () => output.split('\n').filter(l => l.startsWith('{')).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const waitForLog = async (msg, ms = 5_000) => {
    for (let t = 0; t < ms; t += 50) {
      const hit = logs().find(l => l.msg === msg);
      if (hit) return hit;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`log "${msg}" not seen; output:\n${output.slice(-2000)}`);
  };
  return {
    port, base, req, calls, clear, logs, waitForLog, child,
    output: () => output,
    exited: () => exited,
    stop: () => new Promise(resolve => {
      if (exited) return resolve();
      child.once('exit', resolve);
      if (!child.connected) return child.kill('SIGTERM');
      child.send('test:terminate');
      const timer = setTimeout(() => child.kill(), 10000);
      child.once('exit', () => clearTimeout(timer));
    }),
  };
}

function runner() {
  let passed = 0;
  const failures = [];
  return {
    async check(name, fn) {
      try { await fn(); passed++; } catch (e) { failures.push(name); console.error('FAIL', name, '\n ', e.message); process.exitCode = 1; }
    },
    summary: label => console.log(`${passed} ${label} checks ${failures.length ? `passed, ${failures.length} failed` : 'passed'}`),
  };
}

module.exports = { boot, runner, freePort };

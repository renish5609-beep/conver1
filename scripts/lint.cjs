// Dependency-free static checks, run by `npm run lint`:
//   - every server and script JavaScript file parses (node --check);
//   - the app's inline <script> blocks parse;
//   - no tracked file contains a credential-shaped string. The Supabase anon
//     key is allowed (public by design; row level security protects data).
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
let failures = 0;
const fail = msg => { failures++; console.error('FAIL', msg); };

const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);

// 1. Syntax of JS files.
const jsFiles = tracked.filter(f => /\.(c?js|mjs)$/.test(f) && !f.startsWith('ios/') && !f.includes('node_modules/'));
for (const f of jsFiles) {
  const r = spawnSync(process.execPath, ['--check', path.join(root, f)], { encoding: 'utf8' });
  if (r.status !== 0) fail(`${f}: ${r.stderr.split('\n').slice(0, 4).join(' ')}`);
}

// 2. Inline scripts in the HTML pages.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conver-lint-'));
for (const f of tracked.filter(x => /^public\/[^/]+\.html$/.test(x))) {
  const html = fs.readFileSync(path.join(root, f), 'utf8');
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)(?![^>]*type="(?:application\/ld\+json|application\/json|importmap)")[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  blocks.forEach((code, i) => {
    const file = path.join(tmp, `${path.basename(f)}.${i}.js`);
    fs.writeFileSync(file, code);
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (r.status !== 0) fail(`${f} inline script #${i}: ${r.stderr.split('\n').slice(0, 4).join(' ')}`);
  });
}

// 3. Credential-shaped strings in tracked text files.
const SECRET = [
  [/sk-ant-(?:api|admin)\d{2}-[A-Za-z0-9_-]{20,}/, 'Anthropic key'],
  [/\bsk_[a-f0-9]{40,}\b/, 'ElevenLabs key'],
  [/\bre_[A-Za-z0-9]{8,}_[A-Za-z0-9]{16,}\b/, 'Resend key'],
  [/\brnd_[A-Za-z0-9]{20,}\b/, 'Render key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS key'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/, 'GitHub token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
];
const isServiceRoleJwt = jwt => {
  try { return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).role !== 'anon'; } catch { return false; }
};
for (const f of tracked) {
  if (/\.(png|jpe?g|gif|webp|ico|icns|woff2?|ttf|otf|mp3|wav|mp4|pdf|zip)$/i.test(f) || f.endsWith('package-lock.json')) continue;
  let text;
  try { text = fs.readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
  for (const [re, what] of SECRET) if (re.test(text)) fail(`${f}: looks like a committed ${what}`);
  for (const m of text.matchAll(/eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g)) {
    if (isServiceRoleJwt(m[0])) fail(`${f}: contains a non-anon Supabase JWT`);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.error(`${failures} lint problem(s)`); process.exitCode = 1; }
else console.log(`lint passed: ${jsFiles.length} JS files parse, inline scripts parse, no credential-shaped strings in ${tracked.length} tracked files`);

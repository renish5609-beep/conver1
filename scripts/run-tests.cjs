// Runs a named group of Conver's test scripts in sequence and stops at the end
// with a non-zero exit code if any failed. Test-only packages come from
// tests/node_modules (npm ci --prefix tests); NODE_PATH and CONVER_LIB_DIR
// are set to it unless already set.
//
//   node scripts/run-tests.cjs lint | unit | integration | db | e2e | accessibility | all
//
// No group needs credentials or network access: providers are stubbed or
// faked locally, and the stubs refuse non-local hosts.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '..');
const testModules = path.join(root, 'tests', 'node_modules');

const GROUPS = {
  lint: [
    ['node', ['scripts/lint.cjs']],
    ['node', ['scripts/cdn-integrity.cjs']],
    ['node', ['scripts/check-csp-origins.cjs']],
    ['node', ['scripts/supabase-bundle.cjs', '--check']],
    [process.env.PYTHON || 'python3', ['-X', 'utf8', 'scripts/verify-ui-preservation.py']],
  ],
  unit: [
    ['node', ['scripts/stt-lifecycle-test.cjs']],
    ['node', ['scripts/provision-script-test.cjs']],
    ['node', ['scripts/supabase-check-test.cjs']],
  ],
  integration: [
    ['node', ['scripts/server-smoke.cjs']],
    ['node', ['scripts/api-integration.cjs']],
    ['node', ['scripts/ai-live-check-test.cjs']],
  ],
  db: [
    ['node', ['scripts/db-verify.cjs']],
  ],
  e2e: [
    ['node', ['scripts/ui-smoke.cjs', 'public/index.html'], { quiet: true }],
    ['node', ['scripts/entry-smoke.cjs']],
    ['node', ['scripts/landing-smoke.cjs']],
    ['node', ['scripts/sharp-ui-smoke.cjs']],
    ['node', ['scripts/mobile-ui-smoke.cjs']],
    ['node', ['scripts/browser-flows.cjs']],
    ['node', ['scripts/auth-flows.cjs']],
    ['node', ['scripts/ai-live-check-test.cjs', '--browser']],
  ],
  accessibility: [
    ['node', ['scripts/a11y-scan.cjs']],
  ],
};
GROUPS.test = [...GROUPS.unit, ...GROUPS.integration];
GROUPS.all = [...GROUPS.lint, ...GROUPS.unit, ...GROUPS.integration, ...GROUPS.db, ...GROUPS.e2e, ...GROUPS.accessibility];

const group = process.argv[2] || 'test';
if (!GROUPS[group]) {
  console.error(`Unknown group "${group}". Choose one of: ${Object.keys(GROUPS).join(', ')}`);
  process.exit(2);
}
const env = { ...process.env };
if (fs.existsSync(testModules)) {
  env.NODE_PATH = env.NODE_PATH ? `${testModules}${path.delimiter}${env.NODE_PATH}` : testModules;
  env.CONVER_LIB_DIR = env.CONVER_LIB_DIR || testModules;
}

const failed = [];
for (const [cmd, args, opts = {}] of GROUPS[group]) {
  const label = [cmd, ...args].join(' ');
  console.log(`\n▶ ${label}`);
  const r = spawnSync(cmd, args, { cwd: root, env, encoding: 'utf8', stdio: opts.quiet ? 'pipe' : 'inherit' });
  if (opts.quiet) {
    try {
      const out = JSON.parse(r.stdout);
      const bad = out.checks.filter(c => !c.pass);
      console.log(`${out.checks.length - bad.length}/${out.checks.length} checks passed, ${out.issues.length} issues`);
      bad.forEach(c => console.log('  FAIL', c.name, c.error || ''));
      out.issues.forEach(i => console.log('  ISSUE', i));
    } catch { process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); }
  }
  if (r.status !== 0) failed.push(label);
}
console.log(failed.length ? `\n✗ ${failed.length} failed:\n  ${failed.join('\n  ')}` : `\n✓ ${group}: all ${GROUPS[group].length} passed`);
process.exitCode = failed.length ? 1 : 0;

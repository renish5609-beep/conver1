// Prints the server's effective configuration with every secret reduced to
// "set (N chars)" / "not set", plus validation errors and warnings. Makes
// no network calls. Usage: node scripts/diagnose-config.cjs
require('dotenv').config();
const config = require('../lib/config');

let cfg;
try {
  cfg = config.load();
} catch (err) {
  console.error('Configuration error:', err.message);
  process.exit(1);
}
const rows = Object.entries(config.describe(cfg));
const width = Math.max(...rows.map(([k]) => k.length));
for (const [k, v] of rows) console.log(`${k.padEnd(width)}  ${v}`);
const { errors, warnings } = config.validate(cfg);
for (const w of warnings) console.log(`warning: ${w}`);
for (const e of errors) console.log(`error:   ${e}`);
process.exit(errors.length ? 1 : 0);

// Every third-party origin that public/*.html and public/*.js load scripts or
// stylesheets from, or connect to, must be allowed by the matching CSP
// directive in lib/security.js. Run by `npm run lint`.
const fs = require('node:fs');
const path = require('node:path');
const { CSP_SOURCES } = require('../lib/security.js');
const pub = path.resolve(__dirname, '../public');

const allowed = (url, list) => {
  const u = new URL(url);
  return list.some(src => {
    if (!/^[a-z]+:\/\//.test(src)) return false;
    const s = new URL(src.replace('*.', 'wildcard.'));
    if (s.protocol !== u.protocol) return false;
    return src.includes('*.') ? u.hostname.endsWith(s.hostname.replace(/^wildcard/, '')) : u.host === s.host;
  });
};

const found = [];
for (const file of fs.readdirSync(pub).filter(f => /\.(html|js)$/.test(f))) {
  const text = fs.readFileSync(path.join(pub, file), 'utf8');
  for (const m of text.matchAll(/<script\b[^>]*\bsrc="(https:\/\/[^"]+)"/g)) found.push([file, 'script', m[1]]);
  for (const m of text.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*href="(https:\/\/[^"]+)"/g)) found.push([file, 'style', m[1]]);
  for (const m of text.matchAll(/<link\b[^>]*href="(https:\/\/[^"]+)"[^>]*rel="stylesheet"/g)) found.push([file, 'style', m[1]]);
  for (const m of text.matchAll(/fetch\(\s*[`'"](https:\/\/[^`'"$]+)/g)) found.push([file, 'connect', m[1]]);
  for (const m of text.matchAll(/[`'"](wss:\/\/[^/`'"$]+\/)/g)) found.push([file, 'connect', m[1]]);
  for (const m of text.matchAll(/locateFile[^`]*`(https:\/\/[^/`$]+\/)/g)) found.push([file, 'connect', m[1]]);
}

let bad = 0;
for (const [file, kind, url] of found) {
  if (!allowed(url, CSP_SOURCES[kind])) { bad++; console.error(`FAIL ${file}: ${kind} ${url} is not allowed by the CSP in lib/security.js`); }
}
if (bad) process.exitCode = 1;
else console.log(`CSP covers all ${found.length} third-party loads and connections found in public/`);

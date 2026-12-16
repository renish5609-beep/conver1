// Checks the third-party <script> tags in public/*.html:
//   - every one is pinned to an exact version (no @latest, no bare @2) and
//     carries an integrity attribute;
//   - with --fetch, downloads each pinned file, computes its sha384, and
//     reports whether the page's integrity attribute matches;
//   - with --fetch --write, adds or corrects integrity="sha384-..." and
//     crossorigin="anonymous" on each tag.
// A wrong hash stops the browser from running the script, so hashes are only
// ever written from the bytes the CDN actually serves.
//
//   node scripts/cdn-integrity.cjs                 # pin check only, offline
//   node scripts/cdn-integrity.cjs --fetch         # verify against the CDN
//   node scripts/cdn-integrity.cjs --fetch --write # add/fix integrity
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const args = new Set(process.argv.slice(2));
const pub = path.resolve(__dirname, '../public');
const TAG = /<script\b[^>]*\bsrc="(https:\/\/[^"]+)"[^>]*><\/script>/g;
const PINNED = /\/npm\/(@[^/]+\/)?[^/@]+@\d+\.\d+\.\d+[^/]*\//;

(async () => {
  let problems = 0;
  for (const file of fs.readdirSync(pub).filter(f => f.endsWith('.html'))) {
    const full = path.join(pub, file);
    let html = fs.readFileSync(full, 'utf8');
    for (const [tag, url] of [...html.matchAll(TAG)]) {
      const pinned = PINNED.test(url);
      if (!pinned) { problems++; console.error(`UNPINNED ${file}: ${url}`); continue; }
      const have = (tag.match(/\bintegrity="([^"]+)"/) || [])[1];
      if (!args.has('--fetch')) {
        if (!have) { problems++; console.error(`NO SRI   ${file}: ${url} (run with --fetch --write)`); continue; }
        console.log(`pinned   ${file}: ${url} (integrity set)`);
        continue;
      }
      const res = await fetch(url);
      if (!res.ok) { problems++; console.error(`FETCH ${res.status} ${url}`); continue; }
      const want = 'sha384-' + crypto.createHash('sha384').update(Buffer.from(await res.arrayBuffer())).digest('base64');
      if (have === want) { console.log(`ok       ${file}: ${url}`); continue; }
      if (!args.has('--write')) { problems++; console.error(`${have ? 'MISMATCH' : 'MISSING '} ${file}: ${url}\n         expected ${want}`); continue; }
      let next = tag.replace(/\s+integrity="[^"]*"/, '').replace(/\s+crossorigin(="[^"]*")?/, '');
      next = next.replace(/><\/script>$/, ` integrity="${want}" crossorigin="anonymous"></script>`);
      html = html.replace(tag, next);
      console.log(`written  ${file}: ${url}`);
    }
    if (args.has('--write')) fs.writeFileSync(full, html);
  }
  if (problems) { console.error(`${problems} problem(s)`); process.exitCode = 1; }
})().catch(e => { console.error(e.message); process.exitCode = 1; });

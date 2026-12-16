"""Verify the refinement work preserves the original application's contracts.

History: this script was first written for a presentation-only pass, so it
required every <script> block and server.js to be byte-identical to BASE.
The refinement pass (see CONVER_REFINEMENT_REPORT.md) deliberately fixes
functional bugs in the inline script and hardens server.js, so byte equality
no longer describes the contract. The checks below assert what that equality
was protecting, as invariants against BASE:

  * no original element ID, event handler call, form field attribute or named
    function has been removed (markup may move, e.g. a clickable <div> became
    a <button>, and fields may gain attributes such as autocomplete);
  * every original API route still exists with the same method, and every
    route that required authentication still does;
  * Capacitor, CI and native iOS configuration are unchanged; dependencies
    keep their major versions, and only documented unused packages are removed;
  * each page loads its stylesheet and script layers exactly once.
"""
import re, subprocess, pathlib
from html.parser import HTMLParser
BASE = '56d4b025609047386bc3acb3996090ee47c78f74'
ROOT = pathlib.Path(__file__).resolve().parents[1]
def original(path):
    return subprocess.check_output(['git', 'show', f'{BASE}:{path}'], cwd=ROOT).decode()
class Contracts(HTMLParser):
    def __init__(self):
        super().__init__(); self.ids=[]; self.handlers=[]; self.fields=[]; self.srcs=[]
    def handle_starttag(self,tag,attrs):
        attrs=dict(attrs)
        if 'id' in attrs:self.ids.append(attrs['id'])
        for key,value in attrs.items():
            if key.startswith('on'):self.handlers.append((key,value))
        if tag in ['input','select','textarea','option']:
            self.fields.append((tag,{k:v for k,v in attrs.items() if k not in ['class','style']}))
        if tag=='script' and attrs.get('src'):self.srcs.append(attrs['src'].split('?')[0])
def scripts(s):return re.findall(r'<script\b[^>]*>[\s\S]*?</script>',s,re.I)
def functions(s):return set(re.findall(r'(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(',' '.join(scripts(s))))
def field_key(field):
    tag,attrs=field
    return (tag,attrs.get('id'),attrs.get('name'),attrs.get('value'),attrs.get('type'))
count=0
for file in ['public/index.html','public/contact.html','public/privacy.html','public/terms.html','public/cookies.html','public/support.html']:
    before=original(file);after=(ROOT/file).read_text()
    a,b=Contracts(),Contracts();a.feed(before);b.feed(after)
    missing=[i for i in a.ids if i not in set(b.ids)]
    assert not missing,f'{file}: original element IDs removed: {missing}'
    assert len(b.ids)==len(set(b.ids)),f'{file}: duplicate element IDs'
    missing=sorted(set(a.handlers)-set(b.handlers))
    assert not missing,f'{file}: original event handlers removed: {missing}'
    after_fields={}
    for f in b.fields:after_fields.setdefault(field_key(f),[]).append(f[1])
    for f in a.fields:
        candidates=after_fields.get(field_key(f),[])
        assert any(all(c.get(k)==v for k,v in f[1].items()) for c in candidates),f'{file}: form contract changed for {f}'
    missing=sorted(functions(before)-functions(after))
    assert not missing,f'{file}: original functions removed: {missing}'
    # Third-party scripts are compared without their version (Phase II pins
    # exact versions). lottie-web and @11labs/client were never used by any
    # code and are the only removals allowed.
    unver=lambda u: re.sub(r'@(latest|[\d.]+)(?=/)','',u)
    DROPPED={'https://cdnjs.cloudflare.com/ajax/libs/lottie-web/5.12.2/lottie.min.js','https://cdn.jsdelivr.net/npm/@11labs/client/dist/index.umd.js'}
    extra=[s for s in b.srcs if unver(s) not in {unver(x) for x in a.srcs}]
    assert {unver(x) for x in a.srcs}-DROPPED<={unver(x) for x in b.srcs},f'{file}: external scripts removed'
    # Only first-party scripts may be added. /api/config.js (Phase II) is the
    # server's public configuration (Supabase project, redirect URL), loaded
    # before the app script so each environment uses its own project.
    assert set(extra)<={'/studio-ui.js','/studio-header.js','/api/config.js'},f'{file}: unexpected external scripts {extra}'
    for s in set(b.srcs):assert b.srcs.count(s)==1,f'{file}: {s} loads more than once'
    count+=6
if True:
    # The reviewed auth entry block (intro redirect) must still be present once.
    # Updated intentionally: inside the iOS shell (window.Capacitor) a signed-out
    # start shows sign-in instead of redirecting, because landing.html never hides
    # the native splash (launchAutoHide is off). Web behaviour is unchanged and is
    # exercised by scripts/entry-smoke.cjs.
    entry_block = """    const studioAuthView = new URLSearchParams(window.location.search).get('auth');
    // The iOS shell (window.Capacitor) opens /app directly. The marketing page
    // never hides the native splash (launchAutoHide is off), so sending a
    // signed-out app user there would leave them on the splash. Sign in here.
    const inNativeShell = !!window.Capacitor;
    if (!['signin', 'signup'].includes(studioAuthView) && !inNativeShell) {
      window.location.replace('/landing.html');
      return;
    }"""
    assert (ROOT/'public/index.html').read_text().count(entry_block)==1,'Auth entry block changed'
    count+=1
route=re.compile(r"^app\.(get|post|put|delete|patch)\(\s*'([^']+)'\s*,([^\n]*)",re.M)
def routes(src):return {(m.group(1),m.group(2)):('requireAuth' in m.group(3)) for m in route.finditer(src)}
before_routes,after_routes=routes(original('server.js')),routes((ROOT/'server.js').read_text())
for key,authed in before_routes.items():
    assert key in after_routes,f'server.js: route removed {key}'
    assert after_routes[key] or not authed,f'server.js: authentication dropped from {key}'
assert all(after_routes[k] for k in after_routes if k not in before_routes and k[1].startswith('/api/user')),'server.js: new /api/user route without requireAuth'
count+=len(before_routes)
for file in ['capacitor.config.json','codemagic.yaml']:
    assert original(file)==(ROOT/file).read_text(),f'{file}: changed'
    count+=1
# Dependencies (Phase II security pass): versions may rise within the same
# major (security fixes), and only these unused packages may go: nodemailer
# (never required; it carried a high-severity advisory) and cors (replaced by
# lib/security.js originGuard). The original start/dev scripts stay.
import json
def major(v): return re.sub(r'^[^0-9]*','',v).split('.')[0]
pb,pa=json.loads(original('package.json')),json.loads((ROOT/'package.json').read_text())
REMOVED={'nodemailer','cors'}
for name,ver in pb['dependencies'].items():
    if name in REMOVED:
        assert name not in pa['dependencies'],f'package.json: {name} was meant to be removed'
        continue
    assert name in pa['dependencies'],f'package.json: dependency removed {name}'
    assert major(pa['dependencies'][name])==major(ver),f'package.json: {name} changed major version'
for k in ['start','dev']: assert pa['scripts'].get(k)==pb['scripts'][k],f'package.json: script {k} changed'
assert set(pa['dependencies'])-set(pb['dependencies'])<=set(),f'package.json: new runtime dependencies {set(pa["dependencies"])-set(pb["dependencies"])}'
lock=json.loads((ROOT/'package-lock.json').read_text())
assert lock['packages']['']['dependencies']==pa['dependencies'],'package-lock.json out of step with package.json'
count+=3
def sheets(file):return [h.split('?')[0] for h in re.findall(r'<link rel="stylesheet" href="([^"]+)"',(ROOT/file).read_text())]
app_sheets=sheets('public/index.html')
assert app_sheets.count('/studio-sharp.css')==1 and app_sheets.count('/conver-ds.css')==1,'index.html: stylesheet layer missing or duplicated'
assert app_sheets.index('/conver-ds.css')>app_sheets.index('/studio-sharp.css'),'index.html: conver-ds.css must load after studio-sharp.css'
assert '/studio-plasma.css' not in app_sheets,'index.html: retired plasma layer is loaded again'
landing=sheets('public/landing.html')
assert landing.count('/studio-sharp.css')==1 and landing.index('/conver-site.css')>landing.index('/studio-sharp.css'),'landing.html: stylesheet order'
for file in ['public/contact.html','public/privacy.html','public/terms.html','public/cookies.html','public/support.html']:
    s=sheets(file)
    assert s.count('/studio-sharp.css')==1 and s.count('/studio-document.css')==1,f'{file}: stylesheet missing or duplicated'
count+=7
native=subprocess.check_output(['git','diff','--name-only',BASE,'--','ios'],cwd=ROOT).decode().splitlines()
# Info.plist (Phase II): only NSCameraUsageDescription was reworded, because
# the camera is also used for real-time practice, not just profile photos.
assert set(native) <= {'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png','ios/App/App/Info.plist'}, 'Native iOS code/configuration changed'
plist_diff=[l for l in subprocess.check_output(['git','diff','-U0',BASE,'--','ios/App/App/Info.plist'],cwd=ROOT).decode().splitlines() if l[:1] in '+-' and not l.startswith(('+++','---'))]
assert all('profile photo' in l for l in plist_diff) and len(plist_diff)<=2, f'Info.plist changed beyond the camera purpose string: {plist_diff}'
count+=1
print(f'{count} preservation checks passed: no original IDs, handlers, fields or functions removed; every API route kept with its authentication; dependency majors kept, CI and native configuration unchanged; stylesheet layers load once and in order.')

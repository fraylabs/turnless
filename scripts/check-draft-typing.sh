#!/usr/bin/env bash
set -euo pipefail
[ "$(uname -s)" = Linux ] || { echo 'Linux only' >&2; exit 1; }
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BROWSER="$(command -v chromium || command -v chromium-browser || command -v google-chrome || true)"
[ -n "$BROWSER" ] || { echo 'Chromium unavailable' >&2; exit 1; }
SCRATCH="$(mktemp -d)"
SERVER_PID=''
trap '[ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null || true; rm -rf "$SCRATCH"' EXIT
npm install --prefix "$SCRATCH" --no-save --no-audit --no-fund react@17.0.2 react-dom@17.0.2 draft-js@0.11.7 esbuild@0.25.9 > "$SCRATCH/install.log" 2>&1
cp "$ROOT/apps/server/src/agentBrowser/extension/page.js" "$SCRATCH/page.js"
mkdir "$SCRATCH/ext"
cp "$ROOT/apps/server/src/agentBrowser/extension/page.js" "$ROOT/apps/server/src/agentBrowser/extension/rules.js" "$SCRATCH/ext/"
cat > "$SCRATCH/ext/manifest.json" <<'JSON'
{"manifest_version":3,"name":"Draft fixture","version":"1.0","permissions":["debugger","scripting","tabs"],"host_permissions":["http://127.0.0.1/*"],"background":{"service_worker":"worker.js","type":"module"},"content_scripts":[{"matches":["http://127.0.0.1/*"],"js":["bridge.js"],"run_at":"document_end"}]}
JSON
cat > "$SCRATCH/ext/bridge.js" <<'JS'
document.documentElement.dataset.draftBridge = "starting";
chrome.runtime.sendMessage({ready:true}).then(() => { document.documentElement.dataset.draftBridge = "ready"; }).catch(() => { document.documentElement.dataset.draftBridge = "failed"; });
window.addEventListener("message", async event => {
  if (event.source !== window || event.data?.tag !== "draft-fixture-request") return;
  try { const result = await chrome.runtime.sendMessage({text:event.data.text}); window.postMessage({tag:"draft-fixture-response", id:event.data.id, result}, "*"); }
  catch { window.postMessage({tag:"draft-fixture-response", id:event.data.id, result:{error:"fixture_bridge_failed"}}, "*"); }
});
JS
cat > "$SCRATCH/ext/worker.js" <<'JS'
import { prepareRichTyping, checkRichTyping, discardRichTyping, trustedRichInput } from "./page.js";
import { guardedTrustedTypeWith } from "./rules.js";
chrome.runtime.onMessage.addListener((request, sender, respond) => {
  if (request.ready === true) { respond({ready:true}); return; }
  (async () => {
    const id = sender.tab?.id; if (!Number.isInteger(id)) throw Error("fixture_tab_missing");
    const original = await chrome.tabs.get(id);
    const readySite = async () => ({tab:await chrome.tabs.get(id)});
    const inTab = async (tabId, func, args=[]) => (await chrome.scripting.executeScript({target:{tabId},world:"ISOLATED",func,args}))[0].result;
    return guardedTrustedTypeWith({readySite,inTab,debuggerApi:chrome.debugger,prepareRichTyping,checkRichTyping,discardRichTyping,trustedRichInput}, "fixture", "fixture", request.text, original);
  })().then(value=>respond(value),error=>respond({error:error.message,detail:error.detail}));
  return true;
});
JS
cat > "$SCRATCH/fixture.js" <<'JS'
import React from 'react';
import ReactDOM from 'react-dom';
import { Editor, EditorState } from 'draft-js';
const posts = ['Give your AI agent access you can take back. https://actas.dev', 'Give your AI agent access you can take back.\n\nRevoke its ActAs connection, and its next request gets a 401.\n\nhttps://actas.dev'];
const pause = () => new Promise(resolve => setTimeout(resolve, 50));
let bareEnter = 0, submits = 0; document.addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey) bareEnter++; }, true); document.addEventListener('submit', event => { submits++; event.preventDefault(); }, true);
const trusted = text => new Promise(resolve => { const id=crypto.randomUUID(); const timer=setTimeout(()=>{window.removeEventListener('message',listen);resolve({error:'fixture_timeout'});},20000); const listen=event=>{if(event.source===window && event.data?.tag==='draft-fixture-response' && event.data?.id===id){clearTimeout(timer);window.removeEventListener('message',listen);resolve(event.data.result);}}; window.addEventListener('message',listen); window.postMessage({tag:'draft-fixture-request',id,text},'*'); });
function Draft() { const [value,setValue] = React.useState(() => EditorState.createEmpty()); window.__fixtureDraftText = value.getCurrentContent().getPlainText(); return React.createElement("form", null, React.createElement(Editor, { editorState:value, onChange:setValue }), React.createElement("button", {type:"submit"}, "send")); }
async function run() {
  const results=[];
  { for (let i=0; i<200 && document.documentElement.dataset.draftBridge !== 'ready'; i++) await pause(); if(document.documentElement.dataset.draftBridge !== 'ready') throw Error('fixture_bridge_not_ready'); }
  for (const post of posts) {
    ReactDOM.unmountComponentAtNode(document.querySelector('#root'));
    ReactDOM.render(React.createElement(Draft), document.querySelector('#root'));
    await pause();
    const editor=document.querySelector('[contenteditable=true]'); editor.focus();
    const outcome=await trusted(post); await pause();
    results.push({ typed: outcome.typed === true, exact: window.__fixtureDraftText.replace(/\s+$/u,'') === post.replace(/\s+$/u,''), expectedLength:post.length, actualLength:editor.innerText.length, modelLength:window.__fixtureDraftText.length, modelBreaks:[...window.__fixtureDraftText].flatMap((c,i)=>c === "\n" ? [i] : []), bareEnter, submits, expectedBreaks: [...post].flatMap((c,i)=>c === "\n" ? [i] : []), actualBreaks: [...editor.innerText].flatMap((c,i)=>c === "\n" ? [i] : []), bridgeReady: document.documentElement.dataset.draftBridge, error: outcome.error });
    if (outcome.error === 'fixture_timeout') break;
  }
  document.querySelector('#result').textContent=JSON.stringify(results);
  fetch('/release').catch(() => {});
}
run().catch((error) => { document.querySelector('#result').textContent='FIXTURE_ERROR '+String(error); fetch('/release').catch(() => {}); });
JS
"$SCRATCH/node_modules/.bin/esbuild" "$SCRATCH/fixture.js" --bundle --platform=browser --define:global=globalThis --format=esm --outfile="$SCRATCH/fixture-bundle.js" > /dev/null
cat > "$SCRATCH/index.html" <<'HTML'
<!doctype html><html><body><div id="root"></div><output id="result">WAIT</output><img src="/gate" hidden><script>window.onerror=(message,source,line,column)=>{document.querySelector("#result").textContent="ERROR "+message+" "+line+":"+column}; window.onunhandledrejection=(event)=>{document.querySelector("#result").textContent="REJECTION "+String(event.reason)}</script><script type="module" src="/fixture-bundle.js"></script></body></html>
HTML
python3 -u - "$SCRATCH" "$SCRATCH/port" > "$SCRATCH/server.log" 2>&1 <<'PY_SERVER' &
import http.server, os, sys, threading
os.chdir(sys.argv[1])
finished = threading.Event()
class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/gate":
            finished.wait(30)
            self.send_response(204)
            self.end_headers()
            return
        if self.path == "/release":
            finished.set()
            self.send_response(204)
            self.end_headers()
            return
        return super().do_GET()
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
open(sys.argv[2], "w").write(str(server.server_port))
server.serve_forever()
PY_SERVER
SERVER_PID=$!
for i in {1..30}; do [ -s "$SCRATCH/port" ] && break; kill -0 "$SERVER_PID"; sleep 0.2; done
PORT="$(cat "$SCRATCH/port")"
"$BROWSER" --headless --no-sandbox --disable-extensions-except="$SCRATCH/ext" --load-extension="$SCRATCH/ext" --disable-gpu --disable-dev-shm-usage --user-data-dir="$SCRATCH/profile" --timeout=35000 --dump-dom "http://127.0.0.1:$PORT/?head" 2> "$SCRATCH/chromium.log" > "$SCRATCH/output.html"
RESULT="$(rg -o '<output id="result">[^<]*</output>' "$SCRATCH/output.html" || true)"
echo "$RESULT"
if [[ "$RESULT" == *WAIT* || "$RESULT" == *FIXTURE_ERROR* || "$RESULT" == *ERROR* || "$RESULT" == *REJECTION* || -z "$RESULT" ]]; then
  cat "$SCRATCH/chromium.log" >&2
  cat "$SCRATCH/server.log" >&2
  exit 1
fi
python3 - "$RESULT" "head" <<'PY'
import html, json, re, sys
match = re.fullmatch(r'<output id="result">(.*)</output>', sys.argv[1])
if not match:
    raise SystemExit('missing fixture results')
results = json.loads(html.unescape(match.group(1)))
if len(results) != 2:
    raise SystemExit('expected both Draft.js cases')
if not all(item.get('typed') and item.get('exact') and item.get('bareEnter') == 0 and item.get('submits') == 0 for item in results):
    raise SystemExit('trusted typing, exact readback or no-submit check failed')
PY

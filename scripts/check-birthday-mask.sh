#!/usr/bin/env bash
set -euo pipefail
[ "$(uname -s)" = Linux ] || exit 1
cd "$(dirname "$0")/.."
BROWSER="$(command -v chromium || command -v chromium-browser || command -v google-chrome || true)"
[ -n "$BROWSER" ] || exit 1
SCRATCH=$(mktemp -d)
python3 -u -c 'import http.server,sys; s=http.server.ThreadingHTTPServer(("127.0.0.1",0),http.server.SimpleHTTPRequestHandler); open(sys.argv[1],"w").write(str(s.server_port)); s.serve_forever()' "$SCRATCH/port" > "$SCRATCH/server.log" 2>&1 &
SERVER_PID=$!
trap 'kill "$SERVER_PID" 2>/dev/null || true; rm -rf "$SCRATCH"' EXIT
for i in {1..30}; do [ -s "$SCRATCH/port" ] && break; kill -0 "$SERVER_PID"; sleep 0.2; done
PORT=$(cat "$SCRATCH/port")
timeout 60 "$BROWSER" --headless --no-sandbox --disable-gpu --disable-dev-shm-usage --user-data-dir="$SCRATCH/profile" --virtual-time-budget=3000 --dump-dom "http://127.0.0.1:$PORT/apps/server/src/agentBrowser/birthday-mask.fixture.html" > "$SCRATCH/result" 2> "$SCRATCH/error"
if ! grep -q '<output id="result">PASS masked=true</output>' "$SCRATCH/result"; then echo 'Birthday masks missing or unrelated control masked' >&2; exit 1; fi
timeout 60 "$BROWSER" --headless --no-sandbox --disable-gpu --disable-dev-shm-usage --user-data-dir="$SCRATCH/profile2" --virtual-time-budget=3000 --window-size=800,600 --screenshot="$SCRATCH/shot.png" "http://127.0.0.1:$PORT/apps/server/src/agentBrowser/birthday-mask.fixture.html" > /dev/null 2> "$SCRATCH/error"
python3 - "$SCRATCH/shot.png" <<'PY'
import sys,struct,zlib
b=open(sys.argv[1],'rb').read(); p=8; data=b''
while p<len(b):
 n=struct.unpack('>I',b[p:p+4])[0]; k=b[p+4:p+8]; v=b[p+8:p+8+n]; p+=12+n
 if k==b'IHDR': w,h,depth,color,*_=struct.unpack('>IIBBBBB',v)
 if k==b'IDAT': data+=v
 if k==b'IEND': break
assert depth==8 and color in (2,6)
c=3 if color==2 else 4; raw=zlib.decompress(data); stride=w*c; previous=bytearray(stride); rows=[]; pos=0
for y in range(h):
 f=raw[pos]; pos+=1; row=bytearray(raw[pos:pos+stride]); pos+=stride
 for i in range(stride):
  a=row[i-c] if i>=c else 0; u=previous[i]; ul=previous[i-c] if i>=c else 0
  if f==1: row[i]=(row[i]+a)&255
  elif f==2: row[i]=(row[i]+u)&255
  elif f==3: row[i]=(row[i]+((a+u)//2))&255
  elif f==4:
   q=a+u-ul; pa=abs(q-a); pb=abs(q-u); pc=abs(q-ul); row[i]=(row[i]+(a if pa<=pb and pa<=pc else u if pb<=pc else ul))&255
  else: assert f==0
 if y in (35,95,155,215,275): rows.append(row)
 previous=row
pixel=lambda row: tuple(row[100*c:100*c+3])
assert pixel(rows[0])==(0,0,0) and pixel(rows[1])==(0,0,0) and all(pixel(row)!=(0,0,0) for row in rows[2:])

PY
echo 'Chromium birthday mask fixture passed.'

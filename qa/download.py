import hashlib,json,os
from pathlib import Path
from urllib.request import Request,urlopen
import subprocess

assert os.environ.get("GITHUB_ACTIONS")=="true" and os.environ.get("RUNNER_ENVIRONMENT")=="github-hosted"
root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/"turnless-2475"
root.mkdir(mode=0o700)
pin=json.loads(Path(__file__).with_name("archive.json").read_text())
url="https://updates.turnless.sh/stable/Turnless-0.0.601-arm64-signed.zip"
assert pin["url"]==url
out=root/"stable.zip"
with urlopen(Request(url,headers={"User-Agent":"curl-check"}),timeout=120) as response,out.open("xb") as file:
    assert response.status==200 and response.geturl()==url
    while chunk:=response.read(1024*1024):
        file.write(chunk)
with out.open("rb") as file:
    assert hashlib.file_digest(file,"sha256").hexdigest()==pin["sha256"] and out.stat().st_size==pin["bytes"]
subprocess.run(["ditto","-x","-k",out,root],check=True,capture_output=True)

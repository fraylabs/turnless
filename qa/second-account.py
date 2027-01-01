"""On the same disposable Mac, exercise a fresh or expired profile through the signed app."""
import hashlib
import json
import os
from pathlib import Path
import plistlib
import platform
import re
import shutil
import sqlite3
import subprocess
import sys
import time
from urllib.request import Request, urlopen
from playwright.sync_api import sync_playwright

assert os.environ.get("GITHUB_ACTIONS")=="true" and os.environ.get("RUNNER_ENVIRONMENT")=="github-hosted"
assert platform.system()=="Darwin" and platform.machine()=="arm64"
case=sys.argv[1]
assert case == "fresh"
root=Path(os.environ["RUNNER_TEMP"]).resolve(strict=True)/"turnless-2475"
app=root/"Turnless.app"
profile=root/("free-"+case)
profile.mkdir(mode=0o700)
(profile/".turnless-experiment").touch()
(profile/"agents-on").touch(mode=0o600,exist_ok=False)
peer=profile/"codex"
shutil.copyfile(Path(__file__).with_name("free-peer.py"),peer)
peer.chmod(0o700)
settings=profile/"t3/userdata/settings.json"
settings.parent.mkdir(parents=True)
settings.write_text(json.dumps({"providers":{"codex":{"binaryPath":str(peer)}}}))
result=root/"second-account-results.json"
proof={"profile":case,"provider":"local fixture","app":"0.0.601"}
proc=None

def launch(pw,bundle):
    global proc
    env={k:os.environ[k] for k in ("HOME","TMPDIR","USER","LOGNAME","SHELL","LANG","PATH") if k in os.environ}
    env["TURNLESS_EXPERIMENT_ROOT"]=str(profile)
    proc=subprocess.Popen([bundle/"Contents/MacOS/Turnless","--remote-debugging-port=43883"],
                          env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for _ in range(100):
        if proc.poll() is not None: raise RuntimeError("app exit")
        try:
            browser=pw.chromium.connect_over_cdp("http://127.0.0.1:43883",timeout=1100)
            return next(p for c in browser.contexts for p in c.pages if p.evaluate("!!window.desktopBridge"))
        except Exception: time.sleep(1)
    raise TimeoutError()

def stop():
    if proc and proc.poll() is None:
        proc.terminate()
        try: proc.wait(timeout=20)
        except subprocess.TimeoutExpired: proc.kill(); proc.wait()

stage="startup"
try:
    pin=json.loads(Path(__file__).with_name("archive.json").read_text())
    with (root/"stable.zip").open("rb") as handle:
        assert hashlib.file_digest(handle,"sha256").hexdigest()==pin["sha256"]
    subprocess.run(["codesign","--verify","--deep","--strict",app],check=True,capture_output=True)
    with (app/"Contents/Info.plist").open("rb") as handle:
        info=plistlib.load(handle)
    assert info["CFBundleIdentifier"]=="sh.turnless.desktop" and info["CFBundleShortVersionString"]=="0.0.601"
    with sync_playwright() as pw:
        page=launch(pw,app)
        stage="open company switcher"
        page.get_by_role("button",name="Switch company",exact=True).click(timeout=90000)
        stage="open accounts"
        page.get_by_role("button",name="Accounts",exact=True).click(timeout=15000)
        stage="wait for synthetic Codex readiness"
        page.get_by_role("link",name="Open Inbox",exact=True).wait_for(timeout=60000)
        stage="missing tool row"
        page.get_by_role("button",name=re.compile("^Install Claude Code for ")).first.click()
        dialog=page.get_by_role("dialog")
        install=dialog.get_by_role("button",name="Install Claude Code",exact=True)
        install.wait_for(timeout=30000)
        proof["rowOffersInstall"]=True
        page.keyboard.press("Escape")
        stage="new account with missing tool"
        page.get_by_role("button",name="Add account",exact=True).first.click()
        dialog.get_by_text("Claude",exact=True).first.click()
        dialog.get_by_role("button",name="Add and sign in",exact=True).click()
        install.wait_for(timeout=30000)
        proof["addedAccountOffersInstall"]=True
        page.keyboard.press("Escape")
        stage="open Inbox"
        page.get_by_role("link",name="Open Inbox",exact=True).click()
        page.wait_for_url(re.compile(r"/inbox(?:[?#].*)?$"),timeout=15000)
        proof["openedInbox"]=True
except Exception as err:
    proof["failure"]={"stage":stage,"type":type(err).__name__}
    sys.exit(1)
finally:
    stop()
    proof["fixtureInitialized"]=(profile/"initialize").is_file()
    proof["fixtureAccountRead"]=(profile/"account-read").is_file()
    result.write_text(json.dumps(proof,indent=2)+"\n")

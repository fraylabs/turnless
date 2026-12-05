"""Pinned Bend proof verdict + native conformance-table reproducibility check.
Run on Boat. --write updates the checked-in table after intentional model edits.
"""
import hashlib
import os
import platform
from pathlib import Path
import subprocess
import sys
import tarfile
import urllib.request

ROOT = Path(__file__).resolve().parent
CACHE = ROOT.parent.parent / '.cache/task-laws'
VERSION = '2.0.36'
TARGET = platform.system().lower() + '-' + {'x86_64': 'x64', 'arm64': 'arm64', 'aarch64': 'arm64'}[platform.machine()]
DIGEST = {
    'linux-x64': '02089dc0eed0fd5fd6d73c74cc9cffcb2c6638dd3b02ae83f7b8cc57fbe381ba',
    'linux-arm64': 'a14a311e39bad45f9669d4eab39d156b578c945f13a2b7bae20d9c23567a4664',
    'darwin-arm64': '2876687ceb0aba836abc98b3f62c8fc9fb612d124ae2af6814d5ec937760878d',
    'darwin-x64': '925bb306c60260e1cdde56c2b8e4ba0e1eb4cbc88a76372cc0bb389a172dccdf',
}[TARGET]
CACHE.mkdir(parents=True, exist_ok=True)
bend = CACHE / 'toolchain/bin/bend'
if not bend.exists():
    archive = CACHE / 'bend.tar.gz'
    url = f'https://github.com/bendlang/bend/releases/download/v{VERSION}/bend-{VERSION}-{TARGET}.tar.gz'
    with urllib.request.urlopen(url, timeout=60) as source:
        archive.write_bytes(source.read())
    if hashlib.sha256(archive.read_bytes()).hexdigest() != DIGEST:
        raise SystemExit('Bend compiler archive failed integrity check')
    extracted = CACHE / 'extract'
    extracted.mkdir(exist_ok=True)
    with tarfile.open(archive) as bundle:
        bundle.extractall(extracted, filter='data')
    found, = extracted.rglob('bin/bend')
    found.parent.parent.rename(CACHE / 'toolchain')
env = {**os.environ, 'BEND_NO_TELEMETRY': '1'}
def run(args):
    p = subprocess.run(args, cwd=ROOT, env=env, text=True, capture_output=True, timeout=180)
    if p.returncode:
        raise SystemExit(p.stdout + p.stderr)
    return p.stdout + p.stderr
if run([str(bend), 'version']).strip() != f'bend {VERSION}':
    raise SystemExit('Wrong Bend version')
verdict = run([str(bend), 'TASK_PROOF.bend', '--check-only'])
print(verdict, end='')
if 'ALL PROOFS CHECK' not in verdict.splitlines() or 'SOME PROOFS FAIL' in verdict or 'Error:' in verdict:
    raise SystemExit('No successful proof verdict')
# The model is compiled to native code: the table is emitted by Bend, not Python.
print(run([str(bend), 'emit-table.bend', '-o', str(CACHE / 'table.c')]), end='')
print(run(['clang', '-std=c11', '-fbracket-depth=1024', '-O1', str(CACHE / 'table.c'), '-o', str(CACHE / 'table'), '-lm', '-lpthread']), end='')
table = run([str(CACHE / 'table')])
if '--write' in sys.argv:
    (ROOT / 'conformance.csv').write_text(table)
elif (ROOT / 'conformance.csv').read_text() != table:
    raise SystemExit('Bend conformance table differs; regenerate and review it')
print(f'Bend conformance table: {len(table.splitlines()) - 1} rows verified')
# The TypeScript boundary imports this generated module; verify it against the
# native emitter output as part of the same proof gate.
import runpy
runpy.run_path(str(ROOT / 'runtime-policy.py'))['verify'](table, '--write' in sys.argv)
print('Production task-law policy matches the compiled Bend table')

# False implementations remain well typed but must fail their stated law.
import tempfile
mutations = [
    ('quiet_park',
     'case TaskWorking{} TaskOwner{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}',
     'case TaskWorking{} TaskOwner{} TaskWaitOutside{}: TaskDenied{}'),
    ('every_wait_returns',
     'case TaskOnJob{} TaskSystem{} TaskWake{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}',
     'case TaskOnJob{} TaskSystem{} TaskWake{}: TaskDenied{}'),
    ('owner_thread_close',
     'case s TaskOwnerThread{} TaskFinish{}: TaskAllowed{TaskDone{}, TaskAdvance{}, False{}}',
     'case s TaskOwnerThread{} TaskFinish{}: TaskDenied{}'),
    ('verified_admin_close',
     'case s TaskAdmin{} TaskFinish{}: TaskAllowed{TaskDone{}, TaskAdvance{}, False{}}',
     'case s TaskAdmin{} TaskFinish{}: TaskDenied{}'),
]
for law, before, after in mutations:
    with tempfile.TemporaryDirectory(prefix='mutation-', dir=CACHE) as temporary:
        work = Path(temporary)
        source = (ROOT / 'task-lifecycle.bend').read_text()
        if source.count(before) != 1:
            raise SystemExit('Mutation target changed: ' + law)
        (work / 'task-lifecycle.bend').write_text(source.replace(before, after))
        (work / 'TASK_PROOF.bend').write_text((ROOT / 'TASK_PROOF.bend').read_text())
        p = subprocess.run([str(bend), str(work / 'TASK_PROOF.bend'), '--check-only'],
                           cwd=ROOT, env=env, text=True, capture_output=True, timeout=180)
        rejected = p.stdout + p.stderr
        if 'SOME PROOFS FAIL' not in rejected or 'Location: ' + law not in rejected:
            raise SystemExit('Compiler failed to reject mutation ' + law + ':\n' + rejected)
        print('Regression mutation rejected by law: ' + law)

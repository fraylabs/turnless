"""Check the pinned Bend laws, native table and typed regression mutations on Boat."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
root=Path(__file__).resolve().parent
repo=root.parents[2]
bend=repo/'.cache/task-laws/toolchain/bin/bend'
if not bend.exists():
    subprocess.run([sys.executable,str(root.parent/'check.py')],check=True,timeout=600)
cache=repo/'.cache/model-laws'
cache.mkdir(parents=True,exist_ok=True)
env={**os.environ,'BEND_NO_TELEMETRY':'1'}
def run(args,cwd=root):
    p=subprocess.run(args,cwd=cwd,env=env,capture_output=True,text=True,timeout=180)
    text=p.stdout+p.stderr
    if p.returncode: raise SystemExit(text)
    return text
if run([str(bend),'version']).strip()!='bend 2.0.36': raise SystemExit('Wrong Bend compiler pin')
verdict=run([str(bend),'PROOF.bend','--check-only'])
print(verdict,end='')
if 'ALL PROOFS CHECK' not in verdict.splitlines() or 'SOME PROOFS FAIL' in verdict or 'Error:' in verdict:
    raise SystemExit('Model laws did not pass')
print(run([str(bend),'emit.bend','-o',str(cache/'table.c')]),end='')
run(['clang','-std=c11','-fbracket-depth=1024','-O1',str(cache/'table.c'),'-o',str(cache/'table'),'-lm','-lpthread'])
table=run([str(cache/'table')])
if '--write' in sys.argv: (root/'table.csv').write_text(table)
elif (root/'table.csv').read_text()!=table: raise SystemExit('Model conformance table differs')
print('Model-on-send native conformance table: 99 rows verified')
source=(root/'Spec.bend').read_text()
for op in ['PickedSend','CoreSend','Execution','RecoveryExecution','ExistingSessionBuilder']:
    expected='ModelHint{}' if op=='RecoveryExecution' else 'ModelStored{}'
    replacement='ModelStored{}' if op=='RecoveryExecution' else 'ModelHint{}'
    before='case Model'+op+'{}: '+expected
    if source.count(before)!=1: raise SystemExit('Mutation target moved')
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        work=Path(temp)
        (work/'Spec.bend').write_text(source.replace(before,'case Model'+op+'{}: '+replacement))
        (work/'PROOF.bend').write_text((root/'PROOF.bend').read_text())
        ordinary=run([str(bend),str(work/'Spec.bend'),'--check-only'])
        if 'Error:' in ordinary or 'SOME PROOFS FAIL' in ordinary: raise SystemExit('Mutation is not well typed')
        failed=subprocess.run([str(bend),str(work/'PROOF.bend'),'--check-only'],env=env,capture_output=True,text=True,timeout=180)
        failure=failed.stdout+failed.stderr
        if 'SOME PROOFS FAIL' not in failure: raise SystemExit('Mutation escaped: '+op)
        if op=='PickedSend':
            proof=(root/'PROOF.bend').read_text()
            (work/'WITNESS.bend').write_text('import Base\nimport ./Spec.bend as M\n'+proof[proof.index('law opus_55_cannot_downgrade:'):])
            p=subprocess.run([str(bend),str(work/'WITNESS.bend'),'--check-only'],env=env,capture_output=True,text=True,timeout=180)
            if 'SOME PROOFS FAIL' not in p.stdout+p.stderr or 'Location: opus_55_cannot_downgrade' not in p.stdout+p.stderr:
                raise SystemExit('Opus 5.5 downgrade witness was not rejected')
        print('Rejected regression mutation: '+op)

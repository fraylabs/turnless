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
cache=repo/'.cache/model-save-laws'
cache.mkdir(parents=True,exist_ok=True)
env={**os.environ,'BEND_NO_TELEMETRY':'1'}
def run(args,cwd=root):
    p=subprocess.run(args,cwd=cwd,env=env,capture_output=True,text=True,timeout=180)
    text=p.stdout+p.stderr
    if p.returncode: raise SystemExit(text)
    return text
if run([str(bend),'version']).strip()!='bend 2.0.36': raise SystemExit('Wrong Bend compiler pin')
run([sys.executable,str(root/'generate.py'),'--check'])
verdict=run([str(bend),'PROOF.bend','--check-only'])
print(verdict,end='')
if 'ALL PROOFS CHECK' not in verdict.splitlines() or 'SOME PROOFS FAIL' in verdict or 'Error:' in verdict:
    raise SystemExit('Model laws did not pass')
print(run([str(bend),'emit.bend','-o',str(cache/'table.c')]),end='')
run(['clang','-std=c11','-fbracket-depth=4096','-O1',str(cache/'table.c'),'-o',str(cache/'table'),'-lm','-lpthread'])
table=run([str(cache/'table')])
if '--write' in sys.argv: (root/'table.csv').write_text(table)
elif (root/'table.csv').read_text()!=table: raise SystemExit('Model conformance table differs')
print('Model-save native conformance table: 792 rows verified')
source=(root/'Spec.bend').read_text()
for name,before,after in [
    ('MobileMetadataWrite', 'case True{}: Keep{}', 'case True{}: Save{}'),
    ('LegacyRefused', 'case False{}: Save{}', 'case False{}: Refuse{}'),
    ('StaleExpected', '    case Fresh{}: Save{}\n    case Stale{}: Refuse{}\n\ndef decide', '    case Fresh{}: Save{}\n    case Stale{}: Save{}\n\ndef decide'),
    ('RecoveryStale', '    case Missing{}: Refuse{}\n    case Fresh{}: Save{}\n    case Stale{}: Refuse{}', '    case Missing{}: Refuse{}\n    case Fresh{}: Save{}\n    case Stale{}: Save{}'),
    ('TurnWrite', 'case Turn{}: Keep{}', 'case Turn{}: Save{}'),
    ('QueueWrite', 'case QueueDrain{}: Keep{}', 'case QueueDrain{}: Save{}'),
    ('MissingNotice', 'case Keep{}: changed', 'case Keep{}: False{}'),
    ('CreateRefused', 'case Create{}: Save{}', 'case Create{}: Refuse{}'),
]:
    if source.count(before)!=1: raise SystemExit('Mutation target moved: '+name)
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        work=Path(temp)
        # Bend relative imports resolve from each module, including temporary mutations.
        (work/'Model.bend').write_text((root.parent/'model-on-send/Spec.bend').read_text())
        spec=source.replace('import ../model-on-send/Spec.bend as M', 'import ./Model.bend as M')
        proof=(root/'PROOF.bend').read_text().replace('import ../model-on-send/Spec.bend as M', 'import ./Model.bend as M')
        (work/'Spec.bend').write_text(spec.replace(before,after))
        (work/'PROOF.bend').write_text(proof)
        ordinary=run([str(bend),str(work/'Spec.bend'),'--check-only'])
        if 'Error:' in ordinary: raise SystemExit('Mutation is not well typed')
        failed=subprocess.run([str(bend),str(work/'PROOF.bend'),'--check-only'],env=env,capture_output=True,text=True,timeout=180)
        failure=failed.stdout+failed.stderr
        if 'SOME PROOFS FAIL' not in failure: raise SystemExit('Mutation escaped: '+name)
        if name in ['StaleExpected','MobileMetadataWrite']:
            law='stale_opus_55_write' if name=='MobileMetadataWrite' else 'guarded_stale_opus_write'
            witness=proof[proof.index('law '+law+':'):].split('\nlaw ',1)[0]
            (work/'WITNESS.bend').write_text('import Base\nimport ./Model.bend as M\nimport ./Spec.bend as S\n'+witness)
            rejected=subprocess.run([str(bend),str(work/'WITNESS.bend'),'--check-only'],env=env,capture_output=True,text=True,timeout=180)
            if 'SOME PROOFS FAIL' not in rejected.stdout+rejected.stderr or 'Location: '+law not in rejected.stdout+rejected.stderr:
                raise SystemExit('Concrete stale Opus write witness was not rejected')
        print('Rejected regression mutation: '+name)

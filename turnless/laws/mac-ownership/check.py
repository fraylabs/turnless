"""Compiler laws, native emitted table and well-typed regression mutations."""
from pathlib import Path
import os,subprocess,sys,tempfile
root=Path(__file__).resolve().parent
repo=root.parents[2]
bend=repo/'.cache/task-laws/toolchain/bin/bend'
if not bend.exists():subprocess.run([sys.executable,str(root.parent/'check.py')],check=True,timeout=600)
env={**os.environ,'BEND_NO_TELEMETRY':'1'}
cache=repo/'.cache/mac-ownership-laws';cache.mkdir(parents=True,exist_ok=True)
def run(args):
    p=subprocess.run(args,cwd=root,env=env,capture_output=True,text=True,timeout=180)
    if p.returncode:raise SystemExit(p.stdout+p.stderr)
    return p.stdout+p.stderr
assert run([str(bend),'version']).strip()=='bend 2.0.36'
run([sys.executable,str(root/'generate.py'),'--check'])
verdict=run([str(bend),'PROOF.bend','--check-only']);print(verdict,end='')
assert 'ALL PROOFS CHECK' in verdict.splitlines() and 'SOME PROOFS FAIL' not in verdict and 'Error:' not in verdict
run([str(bend),'emit.bend','-o',str(cache/'table.c')])
run(['clang','-std=c11','-fbracket-depth=4096','-O1',str(cache/'table.c'),'-o',str(cache/'table'),'-lm','-lpthread'])
table=run([str(cache/'table')])
if '--write' in sys.argv:(root/'table.csv').write_text(table)
else:assert (root/'table.csv').read_text()==table,'Native ownership table differs'
assert len(table.splitlines())==1281
print('Ownership native table: 1280 rows verified')
source=(root/'Spec.bend').read_text();proof=(root/'PROOF.bend').read_text()
mutations=[
 ('SamePortTakeover','case Foreign{}: Refuse{}','case Foreign{}: Retain{}'),
 ('StaleCleanup','    case _: Refuse{}\n\ndef current','    case _: Delete{}\n\ndef current'),
 ('LiveUpgrade','        case True{}: Refuse{}\n        case False{}: Renew{}','        case True{}: Renew{}\n        case False{}: Renew{}'),
 ('ImplicitHandoff','        case True{}: Handoff{}\n        case False{}: Refuse{}','        case True{}: Handoff{}\n        case False{}: Handoff{}'),
 ('MissingLegacyReceipt','  match receipt:\n    case False{}: Refuse{}','  match receipt:\n    case False{}: Adopt{}'),
 ('LegacyUpgradeBroken','case False{}: Adopt{}','case False{}: Refuse{}'),
 ('RefusalChangesResource','case Refuse{}: before','case Refuse{}: after'),
]
for name,before,after in mutations:
    assert source.count(before)==1,('Mutation target moved',name)
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        work=Path(temp);(work/'Spec.bend').write_text(source.replace(before,after));(work/'PROOF.bend').write_text(proof)
        ordinary=run([str(bend),str(work/'Spec.bend'),'--check-only'])
        assert 'Error:' not in ordinary,('Not a typed mutation',name)
        p=subprocess.run([str(bend),str(work/'PROOF.bend'),'--check-only'],env=env,capture_output=True,text=True,timeout=180)
        assert 'SOME PROOFS FAIL' in p.stdout+p.stderr,('Mutation escaped',name)
        if name=='SamePortTakeover':
            law='same_port_is_not_install_identity'
            witness=proof[proof.index('law '+law+':'):].split('\nlaw ',1)[0]
            (work/'WITNESS.bend').write_text('import Base\nimport ./Spec.bend as S\n'+witness)
            p=subprocess.run([str(bend),str(work/'WITNESS.bend'),'--check-only'],env=env,capture_output=True,text=True,timeout=180)
            assert 'SOME PROOFS FAIL' in p.stdout+p.stderr and 'Location: '+law in p.stdout+p.stderr
        print('Rejected ownership mutation: '+name)

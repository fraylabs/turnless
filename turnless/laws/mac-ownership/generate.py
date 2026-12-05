"""Emit the resource/actor/operation/current-owner policy through native Bend."""
from pathlib import Path
import itertools,sys
root=Path(__file__).parent
resources=['Route','Runtime','Socket','Port']
owners=['Free','Unknown','Current','SameInstall','Foreign']
operations=['Acquire','Update','Remove','Transfer']
actions=['Create','Retain','Renew','Change','Delete','Handoff','Refuse','Adopt']
lines=['import Base','import ./Spec.bend as S','def label(action: S.Action) -> String:','  match action:']
lines += [f'    case S.{name}{{}}: "{i}"' for i,name in enumerate(actions)]
lines += ['def main() -> IO(Unit):','  do IO<Unit>:','    IO.print("resource,owner,operation,matches,alive,explicit,legacy,action")']
count=0
for resource,owner,operation,matches,alive,explicit,legacy in itertools.product(range(4),range(5),range(4),range(2),range(2),range(2),range(2)):
    b=lambda x:'True{}' if x else 'False{}'
    call=f'S.decide(S.{resources[resource]}{{}}, S.{owners[owner]}{{}}, S.{operations[operation]}{{}}, {b(matches)}, {b(alive)}, {b(explicit)}, {b(legacy)})'
    values=','.join(map(str,[resource,owner,operation,matches,alive,explicit,legacy]))
    lines.append(f'    IO.print("{values}," ++ label({call}))')
    count+=1
assert count==1280
contents='\n'.join(lines)+'\n'
if '--check' in sys.argv:
    assert (root/'emit.bend').read_text()==contents,'Emitter differs'
else:(root/'emit.bend').write_text(contents)

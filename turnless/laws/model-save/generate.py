"""Emit all representable writer/origin/guard/selection rows through the native Bend policy."""
from pathlib import Path
import sys
writers=['Create','Bootstrap','Metadata','SettingsSync','Admin','Turn','QueuedTurn','QueueDrain','ServerTurn','RecoveryMeta','RecoveryTurn']
lines=['import Base','import ./Spec.bend as S',
'def label(action: S.Action) -> String:', '  match action:', '    case S.Save{}: "0"', '    case S.Keep{}: "1"', '    case S.Refuse{}: "2"',
'def flag(value: Bool) -> String:', '  match value:', '    case True{}: "1"','    case False{}: "0"',
'def main() -> IO(Unit):','  do IO<Unit>:','    IO.print("writer,origin,guard,saved,proposed,action,notice")']
count=0
for w,writer in enumerate(writers):
    for origin in range(3): # absent / mobile / desktop
        guards=[0] if w in [0,1,5,6,7,8] else [1,2] if w in [4,9,10] else [0,1,2]
        for g in guards:
            for a in ([-1] if w in [0,1] else range(4)):
                for b in range(4):
                    op=f'S.{writer}{{}}'; mobile='True{}' if origin==1 else 'False{}'; guard=['S.Missing{}','S.Fresh{}','S.Stale{}'][g]
                    action=f'S.decide({op}, {mobile}, {guard})'
                    changed='False{}' if a==b else 'True{}'
                    lines.append(f'    IO.print("{w},{origin},{g},{a},{b}," ++ label({action}) ++ "," ++ flag(S.notice({op}, {action}, {changed})))')
                    count+=1
output='\n'.join(lines)+'\n'
path=Path(__file__).with_name('emit.bend')
if '--check' in sys.argv:
    if path.read_text()!=output: raise SystemExit('Writer emitter differs from generator')
else: path.write_text(output)
assert count==792,count

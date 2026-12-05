"""Expand finite proof case splits; the Bend compiler checks every branch."""
from pathlib import Path
from itertools import product
root = Path(__file__).resolve().parent
# One waiting state per waitingOn kind: a person with a question (Asking) or
# without one (OnPerson), a Boat job, one or more tasks, or an outside event.
states = 'Absent Queued Working Asking OnPerson OnJob OnTasks Outside Done Cancelled'.split()
roles = 'Owner OwnerThread Assigner Answerer Admin Human Outsider System'.split()
commands = 'Assign Finish Continue WaitOutside Ask WaitPerson WaitJob WaitTasks Answer Cancel Reassign Deliver Wake'.split()
owner_waits = {'WaitOutside': ('Outside', 'False'), 'Ask': ('Asking', 'True'),
               'WaitPerson': ('OnPerson', 'False'), 'WaitJob': ('OnJob', 'False'),
               'WaitTasks': ('OnTasks', 'False')}
owner_cases = ''
# The owner continues or waits from working, and from a later turn changes or
# ends any wait it chose itself (a person, a job, tasks or an outside event).
# An open question stays with its answerer until answered or the task closes.
for state in ['Working', 'OnPerson', 'OnJob', 'OnTasks', 'Outside']:
    for role in ['Owner', 'OwnerThread']:
        owner_cases += f'    case {state}{{}} {role}{{}} Continue{{}}: Allowed{{Queued{{}}, Advance{{}}, True{{}}}}\n'
        for command, (target, wake) in owner_waits.items():
            owner_cases += f'    case {state}{{}} {role}{{}} {command}{{}}: Allowed{{{target}{{}}, Advance{{}}, {wake}{{}}}}\n'
# From its own thread the owner may also park queued work it has not started:
# the queued delivery is withdrawn and the task wakes on its wait.
for role in ['Owner', 'OwnerThread']:
    for command, (target, wake) in owner_waits.items():
        owner_cases += f'    case Queued{{}} {role}{{}} {command}{{}}: Allowed{{{target}{{}}, Advance{{}}, {wake}{{}}}}\n'
model = '''import Base

type State is Data:
'''+''.join(f'  {s}{{}}\n' for s in states)+'''
type Role is Data:
'''+''.join(f'  {s}{{}}\n' for s in roles)+'''
type Command is Data:
'''+''.join(f'  {s}{{}}\n' for s in commands)+'''
type Change is Data:
  Advance{}
  Preserve{}

type Decision is Data:
  Denied{}
  Allowed{next: State, change: Change, wake: Bool}

# Distinct roles in this finite partition. Real identities may hold several
# roles; the adapter tests each role separately. Asking is an agent question.
# Queued means a never-delivered assignment; retries are a separate layer.
# Every wake (an answer, a message, a job, the waited tasks) returns the task
# to its owner the same way: queued at the next version.
def step(state: State, role: Role, command: Command) -> Decision:
  match state role command:
    case Absent{} System{} Assign{}: Denied{}
    case Absent{} r Assign{}: Allowed{Queued{}, Advance{}, True{}}
    case Absent{} r c: Denied{}
'''+owner_cases+'''    case Asking{} Answerer{} Answer{}: Allowed{Queued{}, Advance{}, True{}}
    case Asking{} Human{} Answer{}: Allowed{Queued{}, Advance{}, True{}}
    case Queued{} System{} Deliver{}: Allowed{Working{}, Preserve{}, False{}}
    case Asking{} System{} Deliver{}: Allowed{Asking{}, Preserve{}, False{}}
    case OnPerson{} System{} Wake{}: Allowed{Queued{}, Advance{}, True{}}
    case OnJob{} System{} Wake{}: Allowed{Queued{}, Advance{}, True{}}
    case OnTasks{} System{} Wake{}: Allowed{Queued{}, Advance{}, True{}}
    case Done{} r c: Denied{}
    case Cancelled{} r c: Denied{}
    case s Owner{} Finish{}: Allowed{Done{}, Advance{}, False{}}
    case s OwnerThread{} Finish{}: Allowed{Done{}, Advance{}, False{}}
    case s Assigner{} Finish{}: Allowed{Done{}, Advance{}, False{}}
    case s Admin{} Finish{}: Allowed{Done{}, Advance{}, False{}}
    case s Human{} Finish{}: Allowed{Done{}, Advance{}, False{}}
    case s Assigner{} Cancel{}: Allowed{Cancelled{}, Advance{}, False{}}
    case s Admin{} Cancel{}: Allowed{Cancelled{}, Advance{}, False{}}
    case s Human{} Cancel{}: Allowed{Cancelled{}, Advance{}, False{}}
    case s Assigner{} Reassign{}: Allowed{Queued{}, Advance{}, True{}}
    case s Admin{} Reassign{}: Allowed{Queued{}, Advance{}, True{}}
    case s Human{} Reassign{}: Allowed{Queued{}, Advance{}, True{}}
    case s r c: Denied{}

def accepted(decision: Decision) -> Bool:
  match decision:
    case Denied{}: False{}
    case Allowed{s, c, w}: True{}

def quiet(decision: Decision) -> Bool:
  match decision:
    case Allowed{Outside{}, Advance{}, False{}}: True{}
    case other: False{}

# A semantic mutation advances unbounded Nat; a delivery claim reserves the
# existing version. Durable SQL enforces one event per (task,version).
def version(change: Change, n: Nat) -> Nat:
  match change:
    case Advance{}: Succ{n}
    case Preserve{}: n

def advances(decision: Decision) -> Bool:
  match decision:
    case Denied{}: True{}
    case Allowed{s, Advance{}, w}: True{}
    case other: False{}

# Independent authority list, checked against every transition branch.
def authority(command: Command, role: Role) -> Bool:
  match command role:
    case Assign{} System{}: False{}
    case Assign{} r: True{}
    case Finish{} Owner{}: True{}
    case Finish{} OwnerThread{}: True{}
    case Finish{} Assigner{}: True{}
    case Finish{} Admin{}: True{}
    case Finish{} Human{}: True{}
    case Continue{} Owner{}: True{}
    case Continue{} OwnerThread{}: True{}
    case WaitOutside{} Owner{}: True{}
    case WaitOutside{} OwnerThread{}: True{}
    case Ask{} Owner{}: True{}
    case Ask{} OwnerThread{}: True{}
    case WaitPerson{} Owner{}: True{}
    case WaitPerson{} OwnerThread{}: True{}
    case WaitJob{} Owner{}: True{}
    case WaitJob{} OwnerThread{}: True{}
    case WaitTasks{} Owner{}: True{}
    case WaitTasks{} OwnerThread{}: True{}
    case Answer{} Answerer{}: True{}
    case Answer{} Human{}: True{}
    case Cancel{} Assigner{}: True{}
    case Cancel{} Admin{}: True{}
    case Cancel{} Human{}: True{}
    case Reassign{} Assigner{}: True{}
    case Reassign{} Admin{}: True{}
    case Reassign{} Human{}: True{}
    case Deliver{} System{}: True{}
    case Wake{} System{}: True{}
    case c r: False{}

def authorized(ok: Bool, result: Decision) -> Bool:
  match ok:
    case True{}: True{}
    case False{}: Bool.not(accepted(result))

# A finite allowance for answered questions with an unchanged durable progress
# snapshot. Asking after three such answers blocks instead of asking again.
type Budget is Data:
  Three{}
  Two{}
  One{}
  Exhausted{}

def spend(budget: Budget) -> Budget:
  match budget:
    case Three{}: Two{}
    case Two{}: One{}
    case One{}: Exhausted{}
    case Exhausted{}: Exhausted{}

def may_ask(budget: Budget) -> Bool:
  match budget:
    case Exhausted{}: False{}
    case other: True{}
'''
(root/'task-lifecycle.bend').write_text(model)
proof='import Base\nimport ./task-lifecycle.bend as T\n\n'
proof+='''law authority:
  for +s: T.State
  for +r: T.Role
  for +c: T.Command
  {T.authorized(T.authority(c, r), T.step(s, r, c)) == True{} : Bool}
def authority(s, r, c):
  match s r c:
'''
for s,r,c in product(states,roles,commands):
    proof+=f'    case T.{s}{{}} T.{r}{{}} T.{c}{{}}: {{==}}\n'
proof+='''
# The assigner already in an existing task can cancel every unfinished state.
law no_dead_end:
  for +s: T.State
  {Bool.or(T.accepted(T.step(s, T.Assigner{}, T.Cancel{})), done(s)) == True{} : Bool}
def no_dead_end(s):
  match s:
'''
for s in states: proof+=f'    case T.{s}{{}}: {{==}}\n'
proof+='''
# The way each waiting state returns to its owner: queued, next version, woken.
def returns(decision: T.Decision) -> Bool:
  match decision:
    case T.Allowed{T.Queued{}, T.Advance{}, True{}}: True{}
    case other: False{}

def wakes(s: T.State) -> Bool:
  match s:
    case T.Asking{}: returns(T.step(T.Asking{}, T.Answerer{}, T.Answer{}))
    case T.OnPerson{}: returns(T.step(T.OnPerson{}, T.System{}, T.Wake{}))
    case T.OnJob{}: returns(T.step(T.OnJob{}, T.System{}, T.Wake{}))
    case T.OnTasks{}: returns(T.step(T.OnTasks{}, T.System{}, T.Wake{}))
    case T.Outside{}: returns(T.step(T.Outside{}, T.Owner{}, T.Continue{}))
    case other: True{}

def reparks(s: T.State) -> Bool:
  match s:
    case T.OnPerson{}: returns(T.step(T.OnPerson{}, T.Owner{}, T.Continue{}))
    case T.OnJob{}: returns(T.step(T.OnJob{}, T.Owner{}, T.Continue{}))
    case T.OnTasks{}: returns(T.step(T.OnTasks{}, T.Owner{}, T.Continue{}))
    case T.Outside{}: returns(T.step(T.Outside{}, T.Owner{}, T.Continue{}))
    case other: True{}

def done(s: T.State) -> Bool:
  match s:
    case T.Absent{}: True{}
    case T.Done{}: True{}
    case T.Cancelled{}: True{}
    case other: False{}

law quiet_park:
  {T.step(T.Working{}, T.Owner{}, T.WaitOutside{}) == T.Allowed{T.Outside{}, T.Advance{}, False{}} : T.Decision}
def quiet_park(): {==}

law owner_exit_from_park:
  {T.step(T.Outside{}, T.Owner{}, T.Continue{}) == T.Allowed{T.Queued{}, T.Advance{}, True{}} : T.Decision}
def owner_exit_from_park(): {==}

# A parked owner can re-park on another wait from any turn.
law owner_reparks:
  for +s: T.State
  {reparks(s) == True{} : Bool}
def owner_reparks(s):
  match s:
''' + ''.join(f'    case T.{s}{{}}: {{==}}\n' for s in states) + '''

law owner_waits_on_job:
  {T.step(T.Working{}, T.Owner{}, T.WaitJob{}) == T.Allowed{T.OnJob{}, T.Advance{}, False{}} : T.Decision}
def owner_waits_on_job(): {==}

law owner_waits_on_tasks:
  {T.step(T.Working{}, T.Owner{}, T.WaitTasks{}) == T.Allowed{T.OnTasks{}, T.Advance{}, False{}} : T.Decision}
def owner_waits_on_tasks(): {==}

law owner_waits_on_person:
  {T.step(T.Working{}, T.Owner{}, T.WaitPerson{}) == T.Allowed{T.OnPerson{}, T.Advance{}, False{}} : T.Decision}
def owner_waits_on_person(): {==}

# Every wait has a way back to its owner, and each one returns it the same way.
law every_wait_returns:
  for +s: T.State
  {wakes(s) == True{} : Bool}
def every_wait_returns(s):
  match s:
''' + ''.join(f'    case T.{s}{{}}: {{==}}\n' for s in states) + '''

law mutation_advances:
  for +s: T.State
  for +r: T.Role
  for +c: T.Command
  {Bool.or(is_delivery(c), T.advances(T.step(s, r, c))) == True{} : Bool}
def mutation_advances(s, r, c):
  match s r c:
'''
for s,r,c in product(states,roles,commands): proof+=f'    case T.{s}{{}} T.{r}{{}} T.{c}{{}}: {{==}}\n'
proof+='''
def is_delivery(command: T.Command) -> Bool:
  match command:
    case T.Deliver{}: True{}
    case other: False{}

law successor_version:
  for +n: Nat
  {T.version(T.Advance{}, n) == Succ{n} : Nat}
def successor_version(n): {==}

law bounded_questions:
  for +b: T.Budget
  {T.may_ask(T.spend(T.spend(T.spend(b)))) == False{} : Bool}
def bounded_questions(b):
  match b:
    case T.Three{}: {==}
    case T.Two{}: {==}
    case T.One{}: {==}
    case T.Exhausted{}: {==}

law exhaustion_absorbs:
  {T.spend(T.Exhausted{}) == T.Exhausted{} : T.Budget}
def exhaustion_absorbs(): {==}
'''
# Definitions must precede laws that normalize them in the pinned compiler.
for helper in ['returns', 'wakes', 'reparks', 'done', 'is_delivery']:
    start = proof.index('def ' + helper + '(')
    end = proof.find('\nlaw ', start)
    block = proof[start:end if end >= 0 else len(proof)]
    proof = proof[:start] + proof[end if end >= 0 else len(proof):]
    insertion = proof.index('law ')
    proof = proof[:insertion] + block + '\n' + proof[insertion:]
(root/'TASK_PROOF.bend').write_text(proof)
emit='import Base\nimport ./task-lifecycle.bend as T\n\n'
emit+='''def result(decision: T.Decision, original: String) -> String:
  match decision:
    case T.Denied{}: "false," ++ original ++ ",0,false"
    case T.Allowed{next, change, wake}:
      "true," ++ state_name(next) ++ "," ++ delta(change) ++ "," ++ boolean(wake)

def delta(change: T.Change) -> String:
  match change:
    case T.Advance{}: "1"
    case T.Preserve{}: "0"

def boolean(value: Bool) -> String:
  match value:
    case True{}: "true"
    case False{}: "false"

def state_name(s: T.State) -> String:
  match s:
'''
for s in states: emit+=f'    case T.{s}{{}}: "{s}"\n'
emit+='\ndef main() -> IO(Unit):\n  do IO<Unit>:\n    IO.print("state,role,command,allowed,next,delta,wake")\n'
for s,r,c in product(states,roles,commands): emit+=f'    IO.print("{s},{r},{c}," ++ result(T.step(T.{s}{{}}, T.{r}{{}}, T.{c}{{}}), "{s}"))\n'
start = emit.index('def result(')
end = emit.index('\ndef delta(', start)
block = emit[start:end]
emit = emit[:start] + emit[end:]
insertion = emit.index('def main(')
emit = emit[:insertion] + block + '\n\n' + emit[insertion:]
(root/'emit-table.bend').write_text(emit)

# Base owns constructor names such as Done; use a task-specific namespace.
import re
constructors = states + roles + commands + ['Advance', 'Preserve', 'Denied', 'Allowed', 'Three', 'Two', 'One', 'Exhausted']
for filename in ['task-lifecycle.bend', 'TASK_PROOF.bend', 'emit-table.bend']:
    path = root / filename
    source = path.read_text()
    source = re.sub(r'\b(' + '|'.join(constructors) + r')(?=\{)', lambda m: 'Task' + m[0], source)
    path.write_text(source)
with (root/'task-lifecycle.bend').open('a') as out:
    out.write('''
# Event reservation is separate from semantic task mutation. Refusal/recovery
# explicitly starts another attempt; without it a second claim is rejected.
type Reservation is Data:
  TaskPending{}
  TaskClaimed{}

def after_claim(event: Reservation) -> Reservation:
  match event:
    case TaskPending{}: TaskClaimed{}
    case TaskClaimed{}: TaskClaimed{}

def can_claim(event: Reservation) -> Bool:
  match event:
    case TaskPending{}: True{}
    case TaskClaimed{}: False{}
''')
with (root/'TASK_PROOF.bend').open('a') as out:
    out.write('''
law claim_once_until_refusal:
  for +event: T.Reservation
  {T.can_claim(T.after_claim(event)) == False{} : Bool}
def claim_once_until_refusal(event):
  match event:
    case T.TaskPending{}: {==}
    case T.TaskClaimed{}: {==}

law claim_preserves_version:
  for +n: Nat
  {T.version(T.TaskPreserve{}, n) == n : Nat}
def claim_preserves_version(n): {==}
''')

with (root/'TASK_PROOF.bend').open('a') as out:
    for name, role in [('verified_assigner_close', 'Assigner'), ('verified_admin_close', 'Admin'), ('owner_thread_close', 'OwnerThread')]:
        out.write('\nlaw ' + name + ':\n  for +s: T.State\n  {Bool.or(done(s), T.accepted(T.step(s, T.Task' + role + '{}, T.TaskFinish{}))) == True{} : Bool}\ndef ' + name + '(s):\n  match s:\n')
        for state in states:
            out.write('    case T.Task' + state + '{}: {==}\n')

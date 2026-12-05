import Base

type State is Data:
  TaskAbsent{}
  TaskQueued{}
  TaskWorking{}
  TaskAsking{}
  TaskOnPerson{}
  TaskOnJob{}
  TaskOnTasks{}
  TaskOutside{}
  TaskDone{}
  TaskCancelled{}

type Role is Data:
  TaskOwner{}
  TaskOwnerThread{}
  TaskAssigner{}
  TaskAnswerer{}
  TaskAdmin{}
  TaskHuman{}
  TaskOutsider{}
  TaskSystem{}

type Command is Data:
  TaskAssign{}
  TaskFinish{}
  TaskContinue{}
  TaskWaitOutside{}
  TaskAsk{}
  TaskWaitPerson{}
  TaskWaitJob{}
  TaskWaitTasks{}
  TaskAnswer{}
  TaskCancel{}
  TaskReassign{}
  TaskDeliver{}
  TaskWake{}

type Change is Data:
  TaskAdvance{}
  TaskPreserve{}

type Decision is Data:
  TaskDenied{}
  TaskAllowed{next: State, change: Change, wake: Bool}

# Distinct roles in this finite partition. Real identities may hold several
# roles; the adapter tests each role separately. Asking is an agent question.
# Queued means a never-delivered assignment; retries are a separate layer.
# Every wake (an answer, a message, a job, the waited tasks) returns the task
# to its owner the same way: queued at the next version.
def step(state: State, role: Role, command: Command) -> Decision:
  match state role command:
    case TaskAbsent{} TaskSystem{} TaskAssign{}: TaskDenied{}
    case TaskAbsent{} r TaskAssign{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskAbsent{} r c: TaskDenied{}
    case TaskWorking{} TaskOwner{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskWorking{} TaskOwner{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskWorking{} TaskOwner{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskWorking{} TaskOwner{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskWorking{} TaskOwner{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskWorking{} TaskOwner{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskWorking{} TaskOwnerThread{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskWorking{} TaskOwnerThread{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskWorking{} TaskOwnerThread{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskWorking{} TaskOwnerThread{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskWorking{} TaskOwnerThread{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskWorking{} TaskOwnerThread{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwner{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnPerson{} TaskOwner{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwner{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOnPerson{} TaskOwner{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwner{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwner{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwnerThread{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnPerson{} TaskOwnerThread{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwnerThread{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOnPerson{} TaskOwnerThread{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwnerThread{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOnPerson{} TaskOwnerThread{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwner{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnJob{} TaskOwner{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwner{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOnJob{} TaskOwner{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwner{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwner{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwnerThread{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnJob{} TaskOwnerThread{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwnerThread{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOnJob{} TaskOwnerThread{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwnerThread{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOnJob{} TaskOwnerThread{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwner{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnTasks{} TaskOwner{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwner{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOnTasks{} TaskOwner{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwner{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwner{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwnerThread{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnTasks{} TaskOwnerThread{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwnerThread{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOnTasks{} TaskOwnerThread{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwnerThread{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOnTasks{} TaskOwnerThread{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwner{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOutside{} TaskOwner{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwner{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOutside{} TaskOwner{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwner{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwner{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwnerThread{} TaskContinue{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOutside{} TaskOwnerThread{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwnerThread{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskOutside{} TaskOwnerThread{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwnerThread{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskOutside{} TaskOwnerThread{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwner{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwner{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskQueued{} TaskOwner{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwner{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwner{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwnerThread{} TaskWaitOutside{}: TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwnerThread{} TaskAsk{}: TaskAllowed{TaskAsking{}, TaskAdvance{}, True{}}
    case TaskQueued{} TaskOwnerThread{} TaskWaitPerson{}: TaskAllowed{TaskOnPerson{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwnerThread{} TaskWaitJob{}: TaskAllowed{TaskOnJob{}, TaskAdvance{}, False{}}
    case TaskQueued{} TaskOwnerThread{} TaskWaitTasks{}: TaskAllowed{TaskOnTasks{}, TaskAdvance{}, False{}}
    case TaskAsking{} TaskAnswerer{} TaskAnswer{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskAsking{} TaskHuman{} TaskAnswer{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskQueued{} TaskSystem{} TaskDeliver{}: TaskAllowed{TaskWorking{}, TaskPreserve{}, False{}}
    case TaskAsking{} TaskSystem{} TaskDeliver{}: TaskAllowed{TaskAsking{}, TaskPreserve{}, False{}}
    case TaskOnPerson{} TaskSystem{} TaskWake{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnJob{} TaskSystem{} TaskWake{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskOnTasks{} TaskSystem{} TaskWake{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case TaskDone{} r c: TaskDenied{}
    case TaskCancelled{} r c: TaskDenied{}
    case s TaskOwner{} TaskFinish{}: TaskAllowed{TaskDone{}, TaskAdvance{}, False{}}
    case s TaskOwnerThread{} TaskFinish{}: TaskAllowed{TaskDone{}, TaskAdvance{}, False{}}
    case s TaskAssigner{} TaskFinish{}: TaskAllowed{TaskDone{}, TaskAdvance{}, False{}}
    case s TaskAdmin{} TaskFinish{}: TaskAllowed{TaskDone{}, TaskAdvance{}, False{}}
    case s TaskHuman{} TaskFinish{}: TaskAllowed{TaskDone{}, TaskAdvance{}, False{}}
    case s TaskAssigner{} TaskCancel{}: TaskAllowed{TaskCancelled{}, TaskAdvance{}, False{}}
    case s TaskAdmin{} TaskCancel{}: TaskAllowed{TaskCancelled{}, TaskAdvance{}, False{}}
    case s TaskHuman{} TaskCancel{}: TaskAllowed{TaskCancelled{}, TaskAdvance{}, False{}}
    case s TaskAssigner{} TaskReassign{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case s TaskAdmin{} TaskReassign{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case s TaskHuman{} TaskReassign{}: TaskAllowed{TaskQueued{}, TaskAdvance{}, True{}}
    case s r c: TaskDenied{}

def accepted(decision: Decision) -> Bool:
  match decision:
    case TaskDenied{}: False{}
    case TaskAllowed{s, c, w}: True{}

def quiet(decision: Decision) -> Bool:
  match decision:
    case TaskAllowed{TaskOutside{}, TaskAdvance{}, False{}}: True{}
    case other: False{}

# A semantic mutation advances unbounded Nat; a delivery claim reserves the
# existing version. Durable SQL enforces one event per (task,version).
def version(change: Change, n: Nat) -> Nat:
  match change:
    case TaskAdvance{}: Succ{n}
    case TaskPreserve{}: n

def advances(decision: Decision) -> Bool:
  match decision:
    case TaskDenied{}: True{}
    case TaskAllowed{s, TaskAdvance{}, w}: True{}
    case other: False{}

# Independent authority list, checked against every transition branch.
def authority(command: Command, role: Role) -> Bool:
  match command role:
    case TaskAssign{} TaskSystem{}: False{}
    case TaskAssign{} r: True{}
    case TaskFinish{} TaskOwner{}: True{}
    case TaskFinish{} TaskOwnerThread{}: True{}
    case TaskFinish{} TaskAssigner{}: True{}
    case TaskFinish{} TaskAdmin{}: True{}
    case TaskFinish{} TaskHuman{}: True{}
    case TaskContinue{} TaskOwner{}: True{}
    case TaskContinue{} TaskOwnerThread{}: True{}
    case TaskWaitOutside{} TaskOwner{}: True{}
    case TaskWaitOutside{} TaskOwnerThread{}: True{}
    case TaskAsk{} TaskOwner{}: True{}
    case TaskAsk{} TaskOwnerThread{}: True{}
    case TaskWaitPerson{} TaskOwner{}: True{}
    case TaskWaitPerson{} TaskOwnerThread{}: True{}
    case TaskWaitJob{} TaskOwner{}: True{}
    case TaskWaitJob{} TaskOwnerThread{}: True{}
    case TaskWaitTasks{} TaskOwner{}: True{}
    case TaskWaitTasks{} TaskOwnerThread{}: True{}
    case TaskAnswer{} TaskAnswerer{}: True{}
    case TaskAnswer{} TaskHuman{}: True{}
    case TaskCancel{} TaskAssigner{}: True{}
    case TaskCancel{} TaskAdmin{}: True{}
    case TaskCancel{} TaskHuman{}: True{}
    case TaskReassign{} TaskAssigner{}: True{}
    case TaskReassign{} TaskAdmin{}: True{}
    case TaskReassign{} TaskHuman{}: True{}
    case TaskDeliver{} TaskSystem{}: True{}
    case TaskWake{} TaskSystem{}: True{}
    case c r: False{}

def authorized(ok: Bool, result: Decision) -> Bool:
  match ok:
    case True{}: True{}
    case False{}: Bool.not(accepted(result))

# A finite allowance for answered questions with an unchanged durable progress
# snapshot. Asking after three such answers blocks instead of asking again.
type Budget is Data:
  TaskThree{}
  TaskTwo{}
  TaskOne{}
  TaskExhausted{}

def spend(budget: Budget) -> Budget:
  match budget:
    case TaskThree{}: TaskTwo{}
    case TaskTwo{}: TaskOne{}
    case TaskOne{}: TaskExhausted{}
    case TaskExhausted{}: TaskExhausted{}

def may_ask(budget: Budget) -> Bool:
  match budget:
    case TaskExhausted{}: False{}
    case other: True{}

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

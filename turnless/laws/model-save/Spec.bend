import Base
import ../model-on-send/Spec.bend as M

type Writer is Data:
  Create{}
  Bootstrap{}
  Metadata{}
  SettingsSync{}
  Admin{}
  Turn{}
  QueuedTurn{}
  QueueDrain{}
  ServerTurn{}
  RecoveryMeta{}
  RecoveryTurn{}

type Guard is Data:
  Missing{}
  Fresh{}
  Stale{}

type Action is Data:
  Save{}
  Keep{}
  Refuse{}

def guarded(guard: Guard) -> Action:
  match guard:
    case Missing{}: Refuse{}
    case Fresh{}: Save{}
    case Stale{}: Refuse{}

def metadata(guard: Guard, mobile: Bool) -> Action:
  match guard:
    case Missing{}:
      match mobile:
        case True{}: Keep{}
        case False{}: Save{}
    case Fresh{}: Save{}
    case Stale{}: Refuse{}

def decide(writer: Writer, mobile: Bool, guard: Guard) -> Action:
  match writer:
    case Create{}: Save{}
    case Bootstrap{}: Save{}
    case Metadata{}: metadata(guard, mobile)
    case SettingsSync{}: metadata(guard, mobile)
    case Admin{}: guarded(guard)
    case Turn{}: Keep{}
    case QueuedTurn{}: Keep{}
    case QueueDrain{}: Keep{}
    case ServerTurn{}: Keep{}
    case RecoveryMeta{}: guarded(guard)
    case RecoveryTurn{}: guarded(guard)

def ignored(action: Action, changed: Bool) -> Bool:
  match action:
    case Save{}: False{}
    case Keep{}: changed
    case Refuse{}: False{}

def notice(writer: Writer, action: Action, changed: Bool) -> Bool:
  match writer:
    case Metadata{}: ignored(action, changed)
    case SettingsSync{}: ignored(action, changed)
    case _: False{}

def commit(action: Action, current: M.Selection, proposed: M.Selection) -> M.Selection:
  match action:
    case Save{}: proposed
    case Keep{}: current
    case Refuse{}: current

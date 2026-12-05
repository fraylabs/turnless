import Base

type Resource is Data:
  Route{}
  Runtime{}
  Socket{}
  Port{}

type Owner is Data:
  Free{}
  Unknown{}
  Current{}
  SameInstall{}
  Foreign{}

type Operation is Data:
  Acquire{}
  Update{}
  Remove{}
  Transfer{}

type Action is Data:
  Create{}
  Retain{}
  Renew{}
  Change{}
  Delete{}
  Handoff{}
  Adopt{}
  Refuse{}

def successor(operation: Operation, alive: Bool) -> Action:
  match operation:
    case Acquire{}:
      match alive:
        case True{}: Refuse{}
        case False{}: Renew{}
    case _: Refuse{}

def current(operation: Operation, explicit: Bool) -> Action:
  match operation:
    case Acquire{}: Retain{}
    case Update{}: Change{}
    case Remove{}: Delete{}
    case Transfer{}:
      match explicit:
        case True{}: Handoff{}
        case False{}: Refuse{}

def legacy_adoption(receipt: Bool, operation: Operation, matches: Bool, alive: Bool) -> Action:
  match receipt:
    case False{}: Refuse{}
    case True{}:
      match operation:
        case Acquire{}:
          match matches:
            case False{}: Refuse{}
            case True{}:
              match alive:
                case True{}: Refuse{}
                case False{}: Adopt{}
        case _: Refuse{}

def claimed(owner: Owner, operation: Operation, matches: Bool, alive: Bool, explicit: Bool, legacy: Bool) -> Action:
  match owner:
    case Free{}:
      match operation:
        case Acquire{}: Create{}
        case _: Refuse{}
    case Unknown{}: legacy_adoption(legacy, operation, matches, alive)
    case Foreign{}: Refuse{}
    case Current{}:
      match matches:
        case True{}: current(operation, explicit)
        case False{}: Refuse{}
    case SameInstall{}:
      match matches:
        case True{}: successor(operation, alive)
        case False{}: Refuse{}

def decide(resource: Resource, owner: Owner, operation: Operation, matches: Bool, alive: Bool, explicit: Bool, legacy: Bool) -> Action:
  claimed(owner, operation, matches, alive, explicit, legacy)


def apply(action: Action, before: Nat, after: Nat) -> Nat:
  match action:
    case Refuse{}: before
    case Retain{}: before
    case _: after

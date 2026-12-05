import Base

type Selection is Data:
  SavedSelection{account: Nat, model: Nat, options: List<&2, Nat>}

type Operation is Data:
  ModelClientSend{}
  ModelPickedSend{}
  ModelCoreSend{}
  ModelBootstrapIngress{}
  ModelBootstrapCore{}
  ModelRecoveryIngress{}
  ModelRecoveryCore{}
  ModelRecoveryExecution{}
  ModelExecution{}
  ModelExistingSessionBuilder{}
  ModelExplicitSave{}

type Origin is Data:
  ModelStored{}
  ModelHint{}

def origin(op: Operation) -> Origin:
  match op:
    case ModelClientSend{}: ModelStored{}
    case ModelPickedSend{}: ModelStored{}
    case ModelCoreSend{}: ModelStored{}
    case ModelBootstrapIngress{}: ModelHint{}
    case ModelBootstrapCore{}: ModelStored{}
    case ModelRecoveryIngress{}: ModelHint{}
    case ModelRecoveryCore{}: ModelHint{}
    case ModelRecoveryExecution{}: ModelHint{}
    case ModelExecution{}: ModelStored{}
    case ModelExistingSessionBuilder{}: ModelStored{}
    case ModelExplicitSave{}: ModelHint{}

def apply(source: Origin, saved: Selection, hint: Selection) -> Selection:
  match source:
    case ModelStored{}: saved
    case ModelHint{}: hint

def choose(op: Operation, saved: Selection, hint: Selection) -> Selection:
  apply(origin(op), saved, hint)

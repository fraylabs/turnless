from pathlib import Path
root=Path(__file__).resolve().parent
ops=['ClientSend','PickedSend','CoreSend','BootstrapIngress','BootstrapCore','RecoveryIngress','RecoveryCore','RecoveryExecution','Execution','ExistingSessionBuilder','ExplicitSave']
hint_ops={'BootstrapIngress','RecoveryIngress','RecoveryCore','RecoveryExecution','ExplicitSave'}
s='import Base\n\ntype Selection is Data:\n  SavedSelection{account: Nat, model: Nat, options: List<&2, Nat>}\n\ntype Operation is Data:\n'
s+=''.join('  Model'+op+'{}\n' for op in ops)
s+='''
type Origin is Data:
  ModelStored{}
  ModelHint{}

def origin(op: Operation) -> Origin:
  match op:
'''
s+=''.join('    case Model'+op+'{}: Model'+('Hint' if op in hint_ops else 'Stored')+'{}\n' for op in ops)
s+='''
def apply(source: Origin, saved: Selection, hint: Selection) -> Selection:
  match source:
    case ModelStored{}: saved
    case ModelHint{}: hint

def choose(op: Operation, saved: Selection, hint: Selection) -> Selection:
  apply(origin(op), saved, hint)
'''
(root/'Spec.bend').write_text(s)
p='import Base\nimport ./Spec.bend as M\n\n'
for op in ops:
    name=op.lower()+'_source'
    expected='hint' if op in hint_ops else 'saved'
    p+=f'''law {name}:
  for +saved: M.Selection
  for +hint: M.Selection
  {{M.choose(M.Model{op}{{}}, saved, hint) == {expected} : M.Selection}}
def {name}(saved, hint): {{==}}

'''
p+='''law saved_change_reaches_existing_builder:
  for +old: M.Selection
  for +saved: M.Selection
  {M.choose(M.ModelExistingSessionBuilder{}, M.choose(M.ModelExplicitSave{}, old, saved), old) == saved : M.Selection}
def saved_change_reaches_existing_builder(old, saved): {==}

law existing_session_55_to_5:
  {M.choose(M.ModelExistingSessionBuilder{}, M.SavedSelection{1n, 5n, []}, M.SavedSelection{1n, 55n, []}) == M.SavedSelection{1n, 5n, []} : M.Selection}
def existing_session_55_to_5(): {==}

law existing_session_5_to_55:
  {M.choose(M.ModelExistingSessionBuilder{}, M.SavedSelection{1n, 55n, []}, M.SavedSelection{1n, 5n, []}) == M.SavedSelection{1n, 55n, []} : M.Selection}
def existing_session_5_to_55(): {==}

law explicit_save_then_send:
  for +old: M.Selection
  for +saved: M.Selection
  for +stale: M.Selection
  {M.choose(M.ModelClientSend{}, M.choose(M.ModelExplicitSave{}, old, saved), stale) == saved : M.Selection}
def explicit_save_then_send(old, saved, stale): {==}

law opus_55_cannot_downgrade:
  {M.choose(M.ModelPickedSend{}, M.SavedSelection{1n, 55n, [9n]}, M.SavedSelection{2n, 5n, [1n]})
    == M.SavedSelection{1n, 55n, [9n]} : M.Selection}
def opus_55_cannot_downgrade(): {==}
'''
(root/'PROOF.bend').write_text(p)
e='''import Base
import ./Spec.bend as M

def label(selection: M.Selection) -> String:
  match selection:
    case M.SavedSelection{account, model, options}: Nat.show(account)

def main() -> IO(Unit):
  do IO<Unit>:
    IO.print("operation,saved,hint,result")
'''
for op in ops:
    for a in range(3):
        for b in range(3):
            e+=f'    IO.print("{op},{a},{b}," ++ label(M.choose(M.Model{op}{{}}, M.SavedSelection{{{a}n, {55 if a == 0 else 5 if a == 1 else 0}n, [9n]}}, M.SavedSelection{{{b}n, {55 if b == 0 else 5 if b == 1 else 0}n, [1n]}})))\n'
(root/'emit.bend').write_text(e)

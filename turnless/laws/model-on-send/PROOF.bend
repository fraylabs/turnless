import Base
import ./Spec.bend as M

law clientsend_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelClientSend{}, saved, hint) == saved : M.Selection}
def clientsend_source(saved, hint): {==}

law pickedsend_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelPickedSend{}, saved, hint) == saved : M.Selection}
def pickedsend_source(saved, hint): {==}

law coresend_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelCoreSend{}, saved, hint) == saved : M.Selection}
def coresend_source(saved, hint): {==}

law bootstrapingress_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelBootstrapIngress{}, saved, hint) == hint : M.Selection}
def bootstrapingress_source(saved, hint): {==}

law bootstrapcore_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelBootstrapCore{}, saved, hint) == saved : M.Selection}
def bootstrapcore_source(saved, hint): {==}

law recoveryingress_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelRecoveryIngress{}, saved, hint) == hint : M.Selection}
def recoveryingress_source(saved, hint): {==}

law recoverycore_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelRecoveryCore{}, saved, hint) == hint : M.Selection}
def recoverycore_source(saved, hint): {==}

law recoveryexecution_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelRecoveryExecution{}, saved, hint) == hint : M.Selection}
def recoveryexecution_source(saved, hint): {==}

law execution_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelExecution{}, saved, hint) == saved : M.Selection}
def execution_source(saved, hint): {==}

law existingsessionbuilder_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelExistingSessionBuilder{}, saved, hint) == saved : M.Selection}
def existingsessionbuilder_source(saved, hint): {==}

law explicitsave_source:
  for +saved: M.Selection
  for +hint: M.Selection
  {M.choose(M.ModelExplicitSave{}, saved, hint) == hint : M.Selection}
def explicitsave_source(saved, hint): {==}

law saved_change_reaches_existing_builder:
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

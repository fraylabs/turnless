import Base
import ../model-on-send/Spec.bend as M
import ./Spec.bend as S

law create_initializes:
  for +mobile: Bool
  for +guard: S.Guard
  {S.decide(S.Create{}, mobile, guard) == S.Save{} : S.Action}
def create_initializes(mobile, guard): {==}

law bootstrap_initializes:
  for +mobile: Bool
  for +guard: S.Guard
  {S.decide(S.Bootstrap{}, mobile, guard) == S.Save{} : S.Action}
def bootstrap_initializes(mobile, guard): {==}

law mobile_metadata_preserves:
  {S.decide(S.Metadata{}, True{}, S.Missing{}) == S.Keep{} : S.Action}
def mobile_metadata_preserves(): {==}

law mobile_settings_sync_preserves:
  {S.decide(S.SettingsSync{}, True{}, S.Missing{}) == S.Keep{} : S.Action}
def mobile_settings_sync_preserves(): {==}

law nonmobile_legacy_still_saves:
  {S.decide(S.Metadata{}, False{}, S.Missing{}) == S.Save{} : S.Action}
def nonmobile_legacy_still_saves(): {==}

law fresh_guard_saves:
  for +mobile: Bool
  {S.decide(S.Metadata{}, mobile, S.Fresh{}) == S.Save{} : S.Action}
def fresh_guard_saves(mobile): {==}

law stale_guard_refuses:
  for +mobile: Bool
  {S.decide(S.Metadata{}, mobile, S.Stale{}) == S.Refuse{} : S.Action}
def stale_guard_refuses(mobile): {==}

law admin_needs_expected:
  for +mobile: Bool
  {S.decide(S.Admin{}, mobile, S.Missing{}) == S.Refuse{} : S.Action}
def admin_needs_expected(mobile): {==}

law admin_fresh_saves:
  for +mobile: Bool
  {S.decide(S.Admin{}, mobile, S.Fresh{}) == S.Save{} : S.Action}
def admin_fresh_saves(mobile): {==}

law admin_stale_refuses:
  for +mobile: Bool
  {S.decide(S.Admin{}, mobile, S.Stale{}) == S.Refuse{} : S.Action}
def admin_stale_refuses(mobile): {==}

law recovery_metadata_fresh_saves:
  for +mobile: Bool
  {S.decide(S.RecoveryMeta{}, mobile, S.Fresh{}) == S.Save{} : S.Action}
def recovery_metadata_fresh_saves(mobile): {==}

law recovery_metadata_stale_refuses:
  for +mobile: Bool
  {S.decide(S.RecoveryMeta{}, mobile, S.Stale{}) == S.Refuse{} : S.Action}
def recovery_metadata_stale_refuses(mobile): {==}

law recovery_turn_fresh_saves:
  for +mobile: Bool
  {S.decide(S.RecoveryTurn{}, mobile, S.Fresh{}) == S.Save{} : S.Action}
def recovery_turn_fresh_saves(mobile): {==}

law recovery_turn_stale_refuses:
  for +mobile: Bool
  {S.decide(S.RecoveryTurn{}, mobile, S.Stale{}) == S.Refuse{} : S.Action}
def recovery_turn_stale_refuses(mobile): {==}

law ordinary_turn_never_writes:
  for +mobile: Bool
  for +guard: S.Guard
  {S.decide(S.Turn{}, mobile, guard) == S.Keep{} : S.Action}
def ordinary_turn_never_writes(mobile, guard): {==}

law queued_turn_never_writes:
  for +mobile: Bool
  for +guard: S.Guard
  {S.decide(S.QueuedTurn{}, mobile, guard) == S.Keep{} : S.Action}
def queued_turn_never_writes(mobile, guard): {==}

law queue_drain_never_writes:
  for +mobile: Bool
  for +guard: S.Guard
  {S.decide(S.QueueDrain{}, mobile, guard) == S.Keep{} : S.Action}
def queue_drain_never_writes(mobile, guard): {==}

law server_turn_never_writes:
  for +mobile: Bool
  for +guard: S.Guard
  {S.decide(S.ServerTurn{}, mobile, guard) == S.Keep{} : S.Action}
def server_turn_never_writes(mobile, guard): {==}

law ignored_mobile_write_then_send:
  for +current: M.Selection
  for +proposed: M.Selection
  {M.choose(M.ModelClientSend{}, S.commit(S.decide(S.Metadata{}, True{}, S.Missing{}), current, proposed), proposed) == current : M.Selection}
def ignored_mobile_write_then_send(current, proposed): {==}

law fresh_save_reaches_existing_builder:
  for +current: M.Selection
  for +proposed: M.Selection
  {M.choose(M.ModelExistingSessionBuilder{}, S.commit(S.decide(S.Metadata{}, False{}, S.Fresh{}), current, proposed), current) == proposed : M.Selection}
def fresh_save_reaches_existing_builder(current, proposed): {==}

law ignored_mismatch_has_notice:
  {S.notice(S.Metadata{}, S.decide(S.Metadata{}, True{}, S.Missing{}), True{}) == True{} : Bool}
def ignored_mismatch_has_notice(): {==}

law ignored_equal_has_no_notice:
  {S.notice(S.Metadata{}, S.decide(S.Metadata{}, True{}, S.Missing{}), False{}) == False{} : Bool}
def ignored_equal_has_no_notice(): {==}

law guarded_save_has_no_ignored_notice:
  {S.notice(S.Metadata{}, S.decide(S.Metadata{}, True{}, S.Fresh{}), True{}) == False{} : Bool}
def guarded_save_has_no_ignored_notice(): {==}

law stale_opus_55_write:
  {S.commit(S.decide(S.Metadata{}, True{}, S.Missing{}), M.SavedSelection{1n, 55n, []}, M.SavedSelection{1n, 5n, []}) == M.SavedSelection{1n, 55n, []} : M.Selection}
def stale_opus_55_write(): {==}

law guarded_stale_opus_write:
  {S.commit(S.decide(S.Metadata{}, False{}, S.Stale{}), M.SavedSelection{1n, 55n, []}, M.SavedSelection{1n, 5n, []}) == M.SavedSelection{1n, 55n, []} : M.Selection}
def guarded_stale_opus_write(): {==}

law fresh_guarded_account_switch:
  {S.commit(S.decide(S.Metadata{}, True{}, S.Fresh{}), M.SavedSelection{1n, 55n, []}, M.SavedSelection{2n, 55n, []}) == M.SavedSelection{2n, 55n, []} : M.Selection}
def fresh_guarded_account_switch(): {==}

law stale_guarded_account_switch_refused:
  {S.commit(S.decide(S.Metadata{}, True{}, S.Stale{}), M.SavedSelection{1n, 55n, []}, M.SavedSelection{2n, 55n, []}) == M.SavedSelection{1n, 55n, []} : M.Selection}
def stale_guarded_account_switch_refused(): {==}

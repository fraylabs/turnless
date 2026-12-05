import Base
import ./Spec.bend as S

law foreign_cannot_acquire:
  for +resource: S.Resource
  for +matches: Bool
  for +alive: Bool
  for +explicit: Bool
  {S.decide(resource, S.Foreign{}, S.Acquire{}, matches, alive, explicit, False{}) == S.Refuse{} : S.Action}
def foreign_cannot_acquire(resource, matches, alive, explicit): {==}

law foreign_cannot_remove:
  for +resource: S.Resource
  for +matches: Bool
  for +alive: Bool
  for +explicit: Bool
  {S.decide(resource, S.Foreign{}, S.Remove{}, matches, alive, explicit, False{}) == S.Refuse{} : S.Action}
def foreign_cannot_remove(resource, matches, alive, explicit): {==}

law same_port_is_not_install_identity:
  {S.decide(S.Route{}, S.Foreign{}, S.Acquire{}, True{}, False{}, False{}, False{}) == S.Refuse{} : S.Action}
def same_port_is_not_install_identity(): {==}

law unknown_cannot_be_adopted:
  for +resource: S.Resource
  for +operation: S.Operation
  for +matches: Bool
  for +alive: Bool
  for +explicit: Bool
  {S.decide(resource, S.Unknown{}, operation, matches, alive, explicit, False{}) == S.Refuse{} : S.Action}
def unknown_cannot_be_adopted(resource, operation, matches, alive, explicit): {==}

law free_initial_acquire:
  for +resource: S.Resource
  {S.decide(resource, S.Free{}, S.Acquire{}, False{}, False{}, False{}, False{}) == S.Create{} : S.Action}
def free_initial_acquire(resource): {==}

law current_can_remove_unchanged:
  for +resource: S.Resource
  for +alive: Bool
  {S.decide(resource, S.Current{}, S.Remove{}, True{}, alive, False{}, False{}) == S.Delete{} : S.Action}
def current_can_remove_unchanged(resource, alive): {==}

law stale_cleanup_cannot_remove:
  for +resource: S.Resource
  for +matches: Bool
  for +alive: Bool
  for +explicit: Bool
  {S.decide(resource, S.SameInstall{}, S.Remove{}, matches, alive, explicit, False{}) == S.Refuse{} : S.Action}
def stale_cleanup_cannot_remove(resource, matches, alive, explicit):
  match matches:
    case True{}: {==}
    case False{}: {==}

law upgrade_waits_for_previous_runtime:
  for +resource: S.Resource
  {S.decide(resource, S.SameInstall{}, S.Acquire{}, True{}, True{}, False{}, False{}) == S.Refuse{} : S.Action}
def upgrade_waits_for_previous_runtime(resource): {==}

law upgrade_can_renew_after_exit:
  for +resource: S.Resource
  {S.decide(resource, S.SameInstall{}, S.Acquire{}, True{}, False{}, False{}, False{}) == S.Renew{} : S.Action}
def upgrade_can_renew_after_exit(resource): {==}

law handoff_must_be_explicit:
  for +resource: S.Resource
  for +alive: Bool
  {S.decide(resource, S.Current{}, S.Transfer{}, True{}, alive, False{}, False{}) == S.Refuse{} : S.Action}
def handoff_must_be_explicit(resource, alive): {==}

law owner_can_handoff:
  for +resource: S.Resource
  for +alive: Bool
  {S.decide(resource, S.Current{}, S.Transfer{}, True{}, alive, True{}, False{}) == S.Handoff{} : S.Action}
def owner_can_handoff(resource, alive): {==}

law changed_route_survives_old_cleanup:
  for +alive: Bool
  {S.decide(S.Route{}, S.Current{}, S.Remove{}, False{}, alive, False{}, False{}) == S.Refuse{} : S.Action}
def changed_route_survives_old_cleanup(alive): {==}

law legacy_upgrade_requires_explicit_transfer:
  {S.decide(S.Route{}, S.Unknown{}, S.Acquire{}, True{}, False{}, False{}, False{}) == S.Refuse{} : S.Action}
def legacy_upgrade_requires_explicit_transfer(): {==}

law verified_legacy_transfer_adopts_after_exit:
  {S.decide(S.Route{}, S.Unknown{}, S.Acquire{}, True{}, False{}, False{}, True{}) == S.Adopt{} : S.Action}
def verified_legacy_transfer_adopts_after_exit(): {==}

law legacy_transfer_cannot_replace_running_owner:
  {S.decide(S.Route{}, S.Unknown{}, S.Acquire{}, True{}, True{}, False{}, True{}) == S.Refuse{} : S.Action}
def legacy_transfer_cannot_replace_running_owner(): {==}

law legacy_transfer_cannot_adopt_changed_route:
  {S.decide(S.Route{}, S.Unknown{}, S.Acquire{}, False{}, False{}, False{}, True{}) == S.Refuse{} : S.Action}
def legacy_transfer_cannot_adopt_changed_route(): {==}

law explicit_receipt_never_overrides_marked_foreign_owner:
  {S.decide(S.Route{}, S.Foreign{}, S.Acquire{}, True{}, False{}, False{}, True{}) == S.Refuse{} : S.Action}
def explicit_receipt_never_overrides_marked_foreign_owner(): {==}

law refused_transition_preserves_resource:
  for +before: Nat
  for +after: Nat
  {S.apply(S.Refuse{}, before, after) == before : Nat}
def refused_transition_preserves_resource(before, after): {==}

law foreign_takeover_preserves_resource:
  for +before: Nat
  for +after: Nat
  {S.apply(S.decide(S.Route{}, S.Foreign{}, S.Acquire{}, True{}, False{}, False{}, False{}), before, after) == before : Nat}
def foreign_takeover_preserves_resource(before, after): {==}

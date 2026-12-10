//// AegisVault policy settings validator.
////
//// A `settings` instance whose `current` datum is an `AegisPolicy`. The
//// ordinary propose/apply/close flow (timelocked, authorized) is delegated
//// unchanged to `contracts_library/settings/reference`; the Aegis extension
//// is `EmergencyPause` — a 0-delay, one-way circuit breaker the guardian can
//// trip instantly without waiting out `apply_delay`.

use cardano/address.{Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use contracts_library/authorization.{is_authorized}
use contracts_library/settings/reference
use contracts_library/settings/types as settings_types
use contracts_library/settings/utils.{expect_continuation}
use aegis/types.{
  AegisPolicy, EmergencyPause, PolicySpendRedeemer, as_spend_redeemer,
  validate_aegis_policy,
}

validator aegis_policy_settings(
  seed_utxo: OutputReference,
  propose_auth: Credential,
  apply_auth: Credential,
  apply_delay: Int,
  settings_token_name: AssetName,
) {
  spend(
    datum: Option<settings_types.SettingsDatum>,
    redeemer: PolicySpendRedeemer,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    when redeemer is {
      EmergencyPause { out_ix } ->
        validate_emergency_pause(datum, out_ix, own_ref, self)
      _ -> {
        expect Some(lib_redeemer) = as_spend_redeemer(redeemer)
        reference.reference_spend(
          propose_auth,
          apply_auth,
          apply_delay,
          datum,
          lib_redeemer,
          own_ref,
          self,
          validate_aegis_policy,
        )
      }
    }
  }

  mint(redeemer: settings_types.MintRedeemer, own_policy: PolicyId, self: Transaction) {
    reference.reference_mint(
      seed_utxo,
      apply_auth,
      settings_token_name,
      redeemer,
      own_policy,
      self,
      validate_aegis_policy,
    )
  }

  else(_) {
    fail
  }
}

/// The guardian — and only the guardian — flips `paused` to `True` with no
/// delay. It cannot unpause, cannot touch the guardian/payees/threshold, and
/// cannot tamper with a pending timelocked proposal: the continuation must be
/// the old policy with `paused` set, and nothing else.
fn validate_emergency_pause(
  datum: Option<settings_types.SettingsDatum>,
  out_ix: Int,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  expect Some(old_settings) = datum
  expect old_policy: AegisPolicy = old_settings.current

  let cont_raw =
    expect_continuation(self.inputs, self.outputs, own_ref, out_ix)
  expect new_settings: settings_types.SettingsDatum = cont_raw
  expect new_policy: AegisPolicy = new_settings.current

  and {
    // already paused is a no-op: rejected
    !old_policy.paused,
    is_authorized(
      old_policy.guardian,
      self.extra_signatories,
      self.withdrawals,
    ),
    new_policy == AegisPolicy { ..old_policy, paused: True },
    new_settings.next == old_settings.next,
    new_settings.next_apply == old_settings.next_apply,
  }
}

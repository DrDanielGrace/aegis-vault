//// AegisVault shared types: the guardrail policy stored in the
//// `aegis_policy_settings` UTxO, its spend redeemer (a strict superset of the
//// settings `SpendRedeemer`), and the append-only audit state the
//// `aegis_audit_spender` maintains inside the wallet datum's `spenders` map.

use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray
use cardano/address.{Credential}
use cardano/assets.{Lovelace}
use contracts_library/settings/types

/// Guardrail policy, stored (as opaque `Data`) in `SettingsDatum.current` of
/// the `aegis_policy_settings` UTxO. Updated only through the settings
/// propose/apply flow (timelocked) or the guardian's `EmergencyPause`.
pub type AegisPolicy {
  /// Circuit breaker: while `True`, `aegis_guard_spender` rejects every spend.
  paused: Bool,
  /// Net lovelace outflow at or above which the guardian must co-authorize.
  escalation_threshold: Lovelace,
  /// Who can pause instantly and co-sign escalated spends.
  guardian: Credential,
  /// Payment credentials the wallet may pay; anything else may never net-gain.
  allowed_payees: List<Credential>,
}

/// Spend redeemer of `aegis_policy_settings`.
///
/// Constructor indices 0, 1, 2 MUST match
/// `contracts_library/settings/types.SpendRedeemer` so that
/// `@contracts-library/meshjs` `proposeParts` / `applyParts` / `closeParts`
/// work directly. `EmergencyPause` (index 3) is the Aegis extension.
pub type PolicySpendRedeemer {
  Propose { out_ix: Int }
  Apply { out_ix: Int }
  Close
  /// 0-delay asymmetric circuit breaker: the guardian flips `paused`
  /// `False -> True` immediately, bypassing the propose/apply timelock.
  EmergencyPause { out_ix: Int }
}

/// Drop the Aegis-only constructor: indices 0–2 are exactly the library's
/// `SpendRedeemer`, so the shared `reference_spend` rules apply unchanged.
pub fn as_spend_redeemer(
  redeemer: PolicySpendRedeemer,
) -> Option<types.SpendRedeemer> {
  when redeemer is {
    Propose { out_ix } -> Some(types.Propose { out_ix })
    Apply { out_ix } -> Some(types.Apply { out_ix })
    Close -> Some(types.Close)
    EmergencyPause { .. } -> None
  }
}

/// Append-only audit state maintained by `aegis_audit_spender` in the wallet
/// datum's `spenders` map. `tip_hash` chains every spend:
/// `tip = blake2b_256(prev_tip ‖ intent_hash ‖ outflow_u64be)`, so the ledger
/// itself proves which intents were executed, in which order, and the exact
/// cumulative spend.
pub type AuditState {
  /// Monotonically increasing spend counter (starts at 0, +1 per spend).
  seq: Int,
  /// Rolling hash chain over (prev_tip, intent_hash, outflow).
  tip_hash: ByteArray,
  /// Cumulative lovelace spent over the wallet's lifetime.
  total_spent: Lovelace,
  /// 32-byte hash of the agent's stated intent for the last spend.
  last_intent_hash: ByteArray,
}

/// Shape check for the `AegisPolicy` stored in `SettingsDatum.current`.
/// Run by the settings validator on mint and on every proposal.
pub fn validate_aegis_policy(raw: Data) -> Bool {
  expect policy: AegisPolicy = raw
  and {
    policy.escalation_threshold > 0,
    !list.is_empty(policy.allowed_payees),
    list.length(policy.allowed_payees) == list.length(
      list.unique(policy.allowed_payees),
    ),
  }
}

/// The only admissible initial `AuditState` at registration time.
pub fn initial_audit_state_valid(raw: Data) -> Bool {
  expect state: AuditState = raw
  and {
    state.seq == 0,
    state.tip_hash == #"",
    state.total_spent == 0,
    state.last_intent_hash == #"",
  }
}

/// The rolling audit tip: `blake2b_256(prev_tip ‖ intent_hash ‖ outflow)`,
/// where `outflow` is the exact 8-byte big-endian encoding of the net lovelace
/// outflow — identical byte-for-byte to what the off-chain SDK computes.
pub fn compute_audit_tip(
  prev_tip: ByteArray,
  intent_hash: ByteArray,
  tx_outflow: Lovelace,
) -> ByteArray {
  blake2b_256(
    prev_tip
      |> bytearray.concat(
          bytearray.concat(
            intent_hash,
            bytearray.from_int_big_endian(tx_outflow, 8),
          ),
        ),
  )
}

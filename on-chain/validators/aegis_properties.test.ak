//// Property-based fuzz tests: AegisVault's core security invariants hold for
//// every randomized input, not just hand-picked vectors.
////
////   • No unapproved credential can ever net-gain value (siphon rejection).
////   • Honest fee-payer change is never a false positive.
////   • The audit tip hash is injective in the spend amount.
////   • Escalated spends always need the guardian.
////   • The circuit breaker can never unpause.

use aiken/fuzz
use cardano/address.{
  Address, Script, VerificationKey, from_script,
}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types as settings_types
use contracts_library/smart_wallet/types as wallet_types
use aegis/accounting
use aegis/types
use aegis/types.{AegisPolicy, EmergencyPause}
use aegis_guard_spender
use aegis_policy_settings

// ----------------------------------------------------------------- fixtures

const a = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wallet_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const ps_policy =
  #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const ps_token = "policy"

const wallet_token = "wallet"

const agent =
  #"11111111111111111111111111111111111111111111111111111111"

const guardian =
  #"22222222222222222222222222222222222222222222222222222222"

const vendor =
  #"33333333333333333333333333333333333333333333333333333333"

const feepayer =
  #"55555555555555555555555555555555555555555555555555555555"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const delay = 1000

fn zero_data() -> Data {
  let d: Data = 0
  d
}

fn nft() -> Assets {
  assets.from_asset(wallet_policy, wallet_token, 1)
}

fn key_addr(vkh: ByteArray) -> Address {
  Address {
    payment_credential: VerificationKey(vkh),
    stake_credential: None,
  }
}

fn base_policy(threshold: Int, paused: Bool) -> AegisPolicy {
  AegisPolicy {
    paused,
    escalation_threshold: threshold,
    guardian: VerificationKey(guardian),
    allowed_payees: [VerificationKey(vendor)],
  }
}

fn settings_ref(p: AegisPolicy) -> Input {
  let current: Data = p
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 7 },
    output: Output {
      address: from_script(ps_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(ps_policy, ps_token, 1),
      datum: InlineDatum(
        settings_types.SettingsDatum { current, next: None, next_apply: None },
      ),
      reference_script: None,
    },
  }
}

fn wallet_out(value: Assets) -> Output {
  Output {
    address: from_script(wallet_policy),
    value: assets.merge(value, nft()),
    datum: InlineDatum(
      wallet_types.WalletDatum {
        spenders: [Pair(a, zero_data())],
        depositors: [],
      },
    ),
    reference_script: None,
  }
}

fn wallet_input(value: Assets) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: wallet_out(value),
  }
}

fn pay_out(vkh: ByteArray, value: Assets) -> Output {
  Output {
    address: key_addr(vkh),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

fn fee_input(lovelace: Int) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 1 },
    output: Output {
      address: key_addr(feepayer),
      value: assets.from_lovelace(lovelace),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// Wallet spend of `payout` lovelace to `payee` plus an honest fee-payer leg,
/// under policy `p` and signature set `signers`.
fn spend_tx(
  p: AegisPolicy,
  wallet_in_ada: Int,
  payout: Int,
  wallet_out_ada: Int,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      wallet_input(assets.from_lovelace(wallet_in_ada)),
      fee_input(5_000_000),
    ],
    outputs: [
      wallet_out(assets.from_lovelace(wallet_out_ada)),
      pay_out(vendor, assets.from_lovelace(payout)),
      pay_out(feepayer, assets.from_lovelace(4_900_000)),
    ],
    reference_inputs: [settings_ref(p)],
    extra_signatories: signers,
  }
}

// ------------------------------------------------- no-net-gain accounting

/// A fabricated fee-payer leg: `cred` puts `in_ada` in and takes `out_ada`
/// back. The wallet leg is irrelevant to this check.
fn foreign_leg_tx(in_ada: Int, out_ada: Int) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      Input {
        output_reference: OutputReference {
          transaction_id: tx_id,
          output_index: 2,
        },
        output: Output {
          address: key_addr(feepayer),
          value: assets.from_lovelace(in_ada),
          datum: NoDatum,
          reference_script: None,
        },
      },
    ],
    outputs: [pay_out(feepayer, assets.from_lovelace(out_ada))],
  }
}

/// Any foreign credential receiving strictly more lovelace than it supplied
/// ALWAYS fails — not one lovelace can be siphoned, no matter the amounts.
test prop_foreign_net_gain_always_rejected(
  amounts via fuzz.tuple(
    fuzz.int_between(2_000_000, 4_000_000_000_000),
    fuzz.int_between(1, 1_000_000),
  ),
) {
  let (in_ada, extra_siphon) = amounts
  !accounting.non_allowlisted_no_net_gain(
    foreign_leg_tx(in_ada, in_ada + extra_siphon),
    Script(wallet_policy),
    [VerificationKey(vendor)],
  )
}

/// An honest fee-payer (out = in - fee, fee < in - 1 ADA) ALWAYS passes —
/// the accounting never false-positives on legitimate change.
test prop_fee_payer_change_never_false_positives(
  amounts via fuzz.tuple(
    fuzz.int_between(2_000_000, 4_000_000_000_000),
    fuzz.int_between(1, 999_999),
  ),
) {
  let (in_ada, fee) = amounts
  accounting.non_allowlisted_no_net_gain(
    foreign_leg_tx(in_ada, in_ada - fee),
    Script(wallet_policy),
    [VerificationKey(vendor)],
  )
}

// ---------------------------------------------------------- audit tip hash

/// The chained tip hash commits to the exact outflow: any tampering with the
/// spend amount produces a different tip, so a forged audit log can never
/// reproduce the on-chain chain.
test prop_audit_tip_sensitive_to_outflow(
  case via fuzz.tuple4(
    fuzz.bytearray_fixed(32),
    fuzz.bytearray_fixed(32),
    fuzz.int_between(1, 1_000_000_000_000_000_000),
    fuzz.int_between(1, 1_000_000_000_000_000),
  ),
) {
  let (prev_tip, intent_hash, outflow, delta) = case
  types.compute_audit_tip(prev_tip, intent_hash, outflow) != types.compute_audit_tip(
    prev_tip,
    intent_hash,
    outflow + delta,
  )
}

// --------------------------------------------------- escalation guardrail

/// An outflow at or above ANY threshold, with no guardian signature, ALWAYS
/// fails — the escalation requirement cannot be dodged by choosing amounts.
test prop_escalated_spend_without_guardian_always_rejected(
  amounts via fuzz.tuple(
    fuzz.int_between(1_000_000, 1_000_000_000_000_000),
    fuzz.int_between(0, 1_000_000_000_000_000),
  ),
) {
  let (threshold, excess) = amounts
  let payout = threshold + excess
  !aegis_guard_spender.aegis_guard_spender.withdraw(
    Script(wallet_policy),
    wallet_token,
    ps_policy,
    ps_token,
    0,
    Script(a),
    spend_tx(
      base_policy(threshold, False),
      payout + 32_000_000,
      payout,
      32_000_000,
      [agent],
    ),
  )
}

// --------------------------------------------------------- circuit breaker

/// For ANY already-paused policy (any valid threshold), EmergencyPause ALWAYS
/// fails — it is a one-way breaker: it cannot unpause and cannot re-pause.
test prop_emergency_pause_never_unpauses(
  threshold via fuzz.int_between(1, 1_000_000_000_000_000),
) {
  let paused_policy: Data = base_policy(threshold, True)
  let old =
    settings_types.SettingsDatum {
      current: paused_policy,
      next: None,
      next_apply: None,
    }
  let unpaused_policy: Data = base_policy(threshold, False)
  let new =
    settings_types.SettingsDatum {
      current: unpaused_policy,
      next: None,
      next_apply: None,
    }
  let settings_value =
    assets.from_lovelace(2_000_000) |> assets.add(ps_policy, "settings", 1)
  let seed =
    OutputReference { transaction_id: tx_id, output_index: 0 }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        Input {
          output_reference: seed,
          output: Output {
            address: from_script(ps_policy),
            value: settings_value,
            datum: InlineDatum(old),
            reference_script: None,
          },
        },
      ],
      outputs: [
        Output {
          address: from_script(ps_policy),
          value: settings_value,
          datum: InlineDatum(new),
          reference_script: None,
        },
      ],
      extra_signatories: [guardian],
    }
  !aegis_policy_settings.aegis_policy_settings.spend(
    seed,
    VerificationKey(agent),
    VerificationKey(agent),
    delay,
    "settings",
    Some(old),
    EmergencyPause { out_ix: 0 },
    seed,
    tx,
  )
}

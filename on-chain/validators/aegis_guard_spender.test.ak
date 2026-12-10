//// Tests for aegis_guard_spender: publish lifecycle, and the three
//// guardrails enforced on every wallet Spend — circuit breaker, payee
//// allowlist (incl. fee-payer-change and native-token siphons), and tiered
//// guardian escalation.

use aiken/crypto.{ScriptHash}
use cardano/address.{
  Address, Credential, Script, VerificationKey, from_script,
}
use cardano/assets.{Assets}
use cardano/certificate.{
  Certificate, RegisterCredential, UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types as settings_types
use contracts_library/smart_wallet/types as wallet_types
use aegis/types.{AegisPolicy}
use aegis_guard_spender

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

const attacker =
  #"44444444444444444444444444444444444444444444444444444444"

const feepayer =
  #"55555555555555555555555555555555555555555555555555555555"

const some_token_policy =
  #"66666666666666666666666666666666666666666666666666666666"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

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

fn base_policy() -> AegisPolicy {
  AegisPolicy {
    paused: False,
    escalation_threshold: 10_000_000,
    guardian: VerificationKey(guardian),
    allowed_payees: [VerificationKey(vendor)],
  }
}

/// The policy settings UTxO as a reference input: NFT + lovelace only
/// (`has_nft_strict`) and an inline `SettingsDatum`.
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

fn wallet_out_with(value: Assets, spenders: Pairs<ScriptHash, Data>) -> Output {
  Output {
    address: from_script(wallet_policy),
    value: assets.merge(value, nft()),
    datum: InlineDatum(wallet_types.WalletDatum { spenders, depositors: [] }),
    reference_script: None,
  }
}

fn wallet_out(value: Assets) -> Output {
  wallet_out_with(value, [Pair(a, zero_data())])
}

fn wallet_input_with(value: Assets, spenders: Pairs<ScriptHash, Data>) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: wallet_out_with(value, spenders),
  }
}

fn wallet_input(value: Assets) -> Input {
  wallet_input_with(value, [Pair(a, zero_data())])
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

fn publish(redeemer: Data, certificate: Certificate, tx: Transaction) -> Bool {
  aegis_guard_spender.aegis_guard_spender.publish(
    Script(wallet_policy),
    wallet_token,
    ps_policy,
    ps_token,
    redeemer,
    certificate,
    tx,
  )
}

fn withdraw(account: Credential, tx: Transaction) -> Bool {
  aegis_guard_spender.aegis_guard_spender.withdraw(
    Script(wallet_policy),
    wallet_token,
    ps_policy,
    ps_token,
    0,
    account,
    tx,
  )
}

/// A spend of `payout` lovelace from the wallet to `payee`, plus a fee-payer
/// leg (`fee_in` funding `fee_change`), against policy `p`.
fn spend_tx(
  p: AegisPolicy,
  wallet_in_ada: Int,
  payee: ByteArray,
  payout: Assets,
  wallet_out_ada: Int,
  fee_in: Int,
  fee_change: Int,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [
      wallet_input(assets.from_lovelace(wallet_in_ada)),
      fee_input(fee_in),
    ],
    outputs: [
      wallet_out(assets.from_lovelace(wallet_out_ada)),
      pay_out(payee, payout),
      pay_out(feepayer, assets.from_lovelace(fee_change)),
    ],
    reference_inputs: [settings_ref(p)],
    extra_signatories: signers,
  }
}

// ---------------------------------------------------------------- publish

test publish_register_valid_stateless_data() {
  publish(
    0,
    RegisterCredential { credential: Script(a), deposit: Never },
    Transaction {
      ..placeholder,
      outputs: [wallet_out(assets.zero)],
    },
  )
}

test publish_register_rejects_nonzero_data() fail {
  let one: Data = 1
  publish(
    0,
    RegisterCredential { credential: Script(a), deposit: Never },
    Transaction {
      ..placeholder,
      outputs: [wallet_out_with(assets.zero, [Pair(a, one)])],
    },
  )
}

test publish_unregister_on_removal() {
  publish(
    0,
    UnregisterCredential { credential: Script(a), refund: Never },
    Transaction {
      ..placeholder,
      inputs: [wallet_input(assets.zero)],
      outputs: [wallet_out_with(assets.zero, [])],
    },
  )
}

test publish_unregister_out_of_band_rejected() fail {
  publish(
    0,
    UnregisterCredential { credential: Script(a), refund: Never },
    Transaction {
      ..placeholder,
      inputs: [wallet_input(assets.zero)],
      outputs: [wallet_out(assets.zero)],
    },
  )
}

// --------------------------------------------------------------- withdraw

test withdraw_under_threshold_to_allowlisted_payee() {
  withdraw(
    Script(a),
    spend_tx(
      base_policy(),
      34_000_000,
      vendor,
      assets.from_lovelace(4_000_000),
      30_000_000,
      5_000_000,
      4_900_000,
      [agent],
    ),
  )
}

test withdraw_rejected_while_paused() fail {
  withdraw(
    Script(a),
    spend_tx(
      AegisPolicy { ..base_policy(), paused: True },
      34_000_000,
      vendor,
      assets.from_lovelace(4_000_000),
      30_000_000,
      5_000_000,
      4_900_000,
      [agent],
    ),
  )
}

test withdraw_payout_to_unapproved_address_rejected() fail {
  withdraw(
    Script(a),
    spend_tx(
      base_policy(),
      34_000_000,
      attacker,
      assets.from_lovelace(3_000_000),
      31_000_000,
      5_000_000,
      4_900_000,
      [agent],
    ),
  )
}

test withdraw_feepayer_change_siphon_rejected() fail {
  // The change output takes back more lovelace than the fee-payer input
  // supplied: a 1 ADA siphon hidden in "change".
  withdraw(
    Script(a),
    spend_tx(
      base_policy(),
      34_000_000,
      vendor,
      assets.from_lovelace(4_000_000),
      30_000_000,
      5_000_000,
      6_000_000,
      [agent],
    ),
  )
}

test withdraw_native_token_siphon_rejected() fail {
  // A native token leaving to an unapproved credential is caught even though
  // the lovelace legs balance.
  withdraw(
    Script(a),
    spend_tx(
      base_policy(),
      34_000_000,
      attacker,
      assets.from_asset(some_token_policy, "gold", 1),
      34_000_000,
      5_000_000,
      4_900_000,
      [agent],
    ),
  )
}

test withdraw_over_threshold_without_guardian_rejected() fail {
  withdraw(
    Script(a),
    spend_tx(
      base_policy(),
      34_000_000,
      vendor,
      assets.from_lovelace(12_000_000),
      22_000_000,
      5_000_000,
      4_900_000,
      [agent],
    ),
  )
}

test withdraw_over_threshold_with_guardian_accepted() {
  withdraw(
    Script(a),
    spend_tx(
      base_policy(),
      34_000_000,
      vendor,
      assets.from_lovelace(12_000_000),
      22_000_000,
      5_000_000,
      4_900_000,
      [agent, guardian],
    ),
  )
}

test withdraw_below_threshold_needs_no_guardian() {
  // Exactly at the boundary minus one: 9_999_999 < 10_000_000 — no guardian.
  withdraw(
    Script(a),
    spend_tx(
      base_policy(),
      34_000_000,
      vendor,
      assets.from_lovelace(9_999_999),
      24_000_001,
      5_000_000,
      4_900_000,
      [agent],
    ),
  )
}

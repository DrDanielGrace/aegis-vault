//// Tests for aegis_audit_spender: registration-time state gating, and the
//// hash-chained audit transition — every spend must carry a 32-byte intent
//// hash, bump seq by one, accumulate the real outflow under the lifetime cap,
//// and extend the tip chain.

use aiken/crypto.{ScriptHash}
use cardano/address.{Credential, Script, from_script}
use cardano/assets.{Assets}
use cardano/certificate.{
  Certificate, RegisterCredential, UnregisterCredential,
}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/smart_wallet/types as wallet_types
use aegis/types.{AuditState, compute_audit_tip}
use aegis_audit_spender

// ----------------------------------------------------------------- fixtures

const a = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const wallet_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const wallet_token = "wallet"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const intent =
  #"000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"

const intent2 =
  #"1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100"

const bad_intent = #"000102030405060708090a0b0c0d0e0f"

const cap = 50_000_000

fn audit_data(s: AuditState) -> Data {
  let d: Data = s
  d
}

fn state(seq: Int, tip: ByteArray, spent: Int, last: ByteArray) -> AuditState {
  AuditState {
    seq,
    tip_hash: tip,
    total_spent: spent,
    last_intent_hash: last,
  }
}

fn nft() -> Assets {
  assets.from_asset(wallet_policy, wallet_token, 1)
}

fn wallet_out_with(value: Assets, spenders: Pairs<ScriptHash, Data>) -> Output {
  Output {
    address: from_script(wallet_policy),
    value: assets.merge(value, nft()),
    datum: InlineDatum(wallet_types.WalletDatum { spenders, depositors: [] }),
    reference_script: None,
  }
}

fn wallet_input_with(value: Assets, spenders: Pairs<ScriptHash, Data>) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: wallet_out_with(value, spenders),
  }
}

fn publish(
  cap: Int,
  redeemer: Data,
  certificate: Certificate,
  tx: Transaction,
) -> Bool {
  aegis_audit_spender.aegis_audit_spender.publish(
    Script(wallet_policy),
    wallet_token,
    cap,
    redeemer,
    certificate,
    tx,
  )
}

fn withdraw(cap: Int, account: Credential, tx: Transaction) -> Bool {
  aegis_audit_spender.aegis_audit_spender.withdraw(
    Script(wallet_policy),
    wallet_token,
    cap,
    0,
    account,
    tx,
  )
}

// ---------------------------------------------------------------- publish

test publish_register_valid_initial_state() {
  publish(
    cap,
    0,
    RegisterCredential { credential: Script(a), deposit: Never },
    Transaction {
      ..placeholder,
      outputs: [
        wallet_out_with(assets.zero, [Pair(a, audit_data(state(0, #"", 0, #"")))]),
      ],
    },
  )
}

test publish_register_rejects_nonzero_initial_state() fail {
  publish(
    cap,
    0,
    RegisterCredential { credential: Script(a), deposit: Never },
    Transaction {
      ..placeholder,
      outputs: [
        wallet_out_with(
          assets.zero,
          [Pair(a, audit_data(state(5, #"", 0, #"")))],
        ),
      ],
    },
  )
}

test publish_register_rejects_zero_lifetime_cap() fail {
  publish(
    0,
    0,
    RegisterCredential { credential: Script(a), deposit: Never },
    Transaction {
      ..placeholder,
      outputs: [
        wallet_out_with(assets.zero, [Pair(a, audit_data(state(0, #"", 0, #"")))]),
      ],
    },
  )
}

test publish_unregister_on_removal() {
  publish(
    cap,
    0,
    UnregisterCredential { credential: Script(a), refund: Never },
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.zero,
          [Pair(a, audit_data(state(3, #"aa", 1_000_000, intent)))],
        ),
      ],
      outputs: [wallet_out_with(assets.zero, [])],
    },
  )
}

// --------------------------------------------------------------- withdraw

test withdraw_advances_seq_total_and_tip() {
  let outflow = 4_000_000
  let old = state(0, #"", 0, #"")
  let new =
    state(1, compute_audit_tip(old.tip_hash, intent, outflow), outflow, intent)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(34_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(30_000_000),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

test withdraw_second_spend_chains_tip() {
  let first_outflow = 4_000_000
  let tip1 = compute_audit_tip(#"", intent, first_outflow)
  let old = state(1, tip1, first_outflow, intent)
  let outflow = 12_000_000
  let new =
    state(
      2,
      compute_audit_tip(old.tip_hash, intent2, outflow),
      old.total_spent + outflow,
      intent2,
    )
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(30_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(18_000_000),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

test withdraw_wrong_intent_hash_length_rejected() fail {
  let outflow = 4_000_000
  let old = state(0, #"", 0, #"")
  let new =
    state(
      1,
      compute_audit_tip(old.tip_hash, bad_intent, outflow),
      outflow,
      bad_intent,
    )
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(34_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(30_000_000),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

test withdraw_forged_tip_rejected() fail {
  let outflow = 4_000_000
  let old = state(0, #"", 0, #"")
  // A tip not equal to blake2b_256("" ‖ intent ‖ outflow) is a forgery.
  let new = state(1, #"deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef", outflow, intent)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(34_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(30_000_000),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

test withdraw_skipped_seq_rejected() fail {
  let outflow = 4_000_000
  let old = state(0, #"", 0, #"")
  let new =
    state(2, compute_audit_tip(old.tip_hash, intent, outflow), outflow, intent)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(34_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(30_000_000),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

test withdraw_over_lifetime_cap_rejected() fail {
  let outflow = 12_000_000
  let old = state(3, #"aa", 45_000_000, intent)
  let new =
    state(
      4,
      compute_audit_tip(old.tip_hash, intent2, outflow),
      old.total_spent + outflow,
      intent2,
    )
  // 45 + 12 = 57 > 50 ADA lifetime cap.
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(30_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(18_000_000),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

test withdraw_zero_outflow_rejected() fail {
  let old = state(0, #"", 0, #"")
  let new =
    state(1, compute_audit_tip(old.tip_hash, intent, 0), 0, intent)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(34_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(34_000_000),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

test withdraw_underreported_outflow_rejected() fail {
  // The real outflow is 4 ADA, but the state claims only 1 ADA was spent:
  // both the accumulation and the tip hash must be forged to pass — they can't.
  let real_outflow = 4_000_000
  let old = state(0, #"", 0, #"")
  let claimed = 1_000_000
  let new =
    state(
      1,
      compute_audit_tip(old.tip_hash, intent, claimed),
      claimed,
      intent,
    )
  let tx =
    Transaction {
      ..placeholder,
      inputs: [
        wallet_input_with(
          assets.from_lovelace(34_000_000),
          [Pair(a, audit_data(old))],
        ),
      ],
      outputs: [
        wallet_out_with(
          assets.from_lovelace(34_000_000 - real_outflow),
          [Pair(a, audit_data(new))],
        ),
      ],
    }
  withdraw(cap, Script(a), tx)
}

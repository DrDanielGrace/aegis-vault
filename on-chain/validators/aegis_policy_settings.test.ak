//// Tests for aegis_policy_settings: the AegisPolicy shape gate on
//// mint/propose, and the EmergencyPause circuit breaker — who may trip it and
//// what exactly the continuation may change.

use aiken/interval
use cardano/address.{VerificationKey, from_script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/settings/types as settings_types
use aegis/types.{
  AegisPolicy, EmergencyPause, PolicySpendRedeemer, Propose,
}
use aegis_policy_settings

// ----------------------------------------------------------------- fixtures

const policy =
  #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const other_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const token = "settings"

const proposer =
  #"11111111111111111111111111111111111111111111111111111111"

const applier =
  #"22222222222222222222222222222222222222222222222222222222"

const guardian =
  #"33333333333333333333333333333333333333333333333333333333"

const vendor =
  #"44444444444444444444444444444444444444444444444444444444"

const attacker =
  #"55555555555555555555555555555555555555555555555555555555"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

const delay = 1000

const now = 1500

const window = 1000

fn seed_ref() -> OutputReference {
  OutputReference { transaction_id: tx_id, output_index: 0 }
}

fn seed_input() -> Input {
  Input {
    output_reference: seed_ref(),
    output: Output {
      address: from_script(other_policy),
      value: assets.from_lovelace(1_000_000),
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn nft_value() -> assets.Assets {
  assets.from_lovelace(2_000_000) |> assets.add(policy, token, 1)
}

fn base_policy() -> AegisPolicy {
  AegisPolicy {
    paused: False,
    escalation_threshold: 10_000_000,
    guardian: VerificationKey(guardian),
    allowed_payees: [VerificationKey(vendor)],
  }
}

fn datum_with_policy(p: AegisPolicy) -> settings_types.SettingsDatum {
  let current: Data = p
  settings_types.SettingsDatum { current, next: None, next_apply: None }
}

fn settings_out(d: settings_types.SettingsDatum, value: assets.Assets) -> Output {
  Output {
    address: from_script(policy),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn settings_in(d: settings_types.SettingsDatum) -> Input {
  Input {
    output_reference: seed_ref(),
    output: settings_out(d, nft_value()),
  }
}

fn mint(redeemer: settings_types.MintRedeemer, tx: Transaction) -> Bool {
  aegis_policy_settings.aegis_policy_settings.mint(
    seed_ref(),
    VerificationKey(proposer),
    VerificationKey(applier),
    delay,
    token,
    redeemer,
    policy,
    tx,
  )
}

fn spend(
  redeemer: PolicySpendRedeemer,
  input_datum: settings_types.SettingsDatum,
  tx: Transaction,
) -> Bool {
  aegis_policy_settings.aegis_policy_settings.spend(
    seed_ref(),
    VerificationKey(proposer),
    VerificationKey(applier),
    delay,
    token,
    Some(input_datum),
    redeemer,
    seed_ref(),
    tx,
  )
}

// ------------------------------------------------------------------- mint

fn mint_tx(p: AegisPolicy) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [seed_input()],
    outputs: [settings_out(datum_with_policy(p), nft_value())],
    mint: assets.from_asset(policy, token, 1),
    extra_signatories: [applier],
  }
}

test mint_valid_policy_accepted() {
  mint(settings_types.Mint { out_ix: 0 }, mint_tx(base_policy()))
}

test mint_zero_threshold_rejected() fail {
  mint(
    settings_types.Mint { out_ix: 0 },
    mint_tx(AegisPolicy { ..base_policy(), escalation_threshold: 0 }),
  )
}

test mint_empty_payees_rejected() fail {
  mint(
    settings_types.Mint { out_ix: 0 },
    mint_tx(AegisPolicy { ..base_policy(), allowed_payees: [] }),
  )
}

test mint_duplicate_payees_rejected() fail {
  mint(
    settings_types.Mint { out_ix: 0 },
    mint_tx(
      AegisPolicy {
        ..base_policy(),
        allowed_payees: [VerificationKey(vendor), VerificationKey(vendor)],
      },
    ),
  )
}

// --------------------------------------------------------- emergency pause

fn pause_tx(
  old: settings_types.SettingsDatum,
  new: settings_types.SettingsDatum,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [settings_in(old)],
    outputs: [settings_out(new, nft_value())],
    extra_signatories: signers,
  }
}

fn paused_once(p: AegisPolicy) -> settings_types.SettingsDatum {
  let current: Data = AegisPolicy { ..p, paused: True }
  settings_types.SettingsDatum { current, next: None, next_apply: None }
}

test emergency_pause_by_guardian_succeeds() {
  spend(
    EmergencyPause { out_ix: 0 },
    datum_with_policy(base_policy()),
    pause_tx(
      datum_with_policy(base_policy()),
      paused_once(base_policy()),
      [guardian],
    ),
  )
}

test emergency_pause_by_non_guardian_rejected() fail {
  spend(
    EmergencyPause { out_ix: 0 },
    datum_with_policy(base_policy()),
    pause_tx(
      datum_with_policy(base_policy()),
      paused_once(base_policy()),
      [attacker],
    ),
  )
}

test emergency_pause_unpause_rejected() fail {
  let already_paused: Data = AegisPolicy { ..base_policy(), paused: True }
  let old = settings_types.SettingsDatum { current: already_paused, next: None, next_apply: None }
  spend(
    EmergencyPause { out_ix: 0 },
    old,
    pause_tx(old, datum_with_policy(base_policy()), [guardian]),
  )
}

test emergency_pause_cannot_add_payee() fail {
  let sneaky: Data =
    AegisPolicy {
      ..base_policy(),
      paused: True,
      allowed_payees: [VerificationKey(vendor), VerificationKey(attacker)],
    }
  spend(
    EmergencyPause { out_ix: 0 },
    datum_with_policy(base_policy()),
    pause_tx(
      datum_with_policy(base_policy()),
      settings_types.SettingsDatum { current: sneaky, next: None, next_apply: None },
      [guardian],
    ),
  )
}

test emergency_pause_cannot_swap_guardian() fail {
  let sneaky: Data =
    AegisPolicy {
      ..base_policy(),
      paused: True,
      guardian: VerificationKey(attacker),
    }
  spend(
    EmergencyPause { out_ix: 0 },
    datum_with_policy(base_policy()),
    pause_tx(
      datum_with_policy(base_policy()),
      settings_types.SettingsDatum { current: sneaky, next: None, next_apply: None },
      [guardian],
    ),
  )
}

test emergency_pause_preserves_pending_proposal() {
  let pending: Data = {
    let p: Data =
      AegisPolicy { ..base_policy(), escalation_threshold: 20_000_000 }
    p
  }
  let old =
    settings_types.SettingsDatum {
      current: {
        let p: Data = base_policy()
        p
      },
      next: Some(pending),
      next_apply: Some(now + delay),
    }
  let new =
    settings_types.SettingsDatum {
      current: {
        let p: Data = AegisPolicy { ..base_policy(), paused: True }
        p
      },
      next: Some(pending),
      next_apply: Some(now + delay),
    }
  spend(EmergencyPause { out_ix: 0 }, old, pause_tx(old, new, [guardian]))
}

test emergency_pause_cannot_clear_pending_proposal() fail {
  let pending: Data = {
    let p: Data =
      AegisPolicy { ..base_policy(), escalation_threshold: 20_000_000 }
    p
  }
  let old =
    settings_types.SettingsDatum {
      current: {
        let p: Data = base_policy()
        p
      },
      next: Some(pending),
      next_apply: Some(now + delay),
    }
  spend(
    EmergencyPause { out_ix: 0 },
    old,
    pause_tx(old, paused_once(base_policy()), [guardian]),
  )
}

// -------------------------------------------------- delegated propose/apply

test propose_valid_policy_accepted() {
  let next: Data = AegisPolicy { ..base_policy(), paused: True }
  let old = datum_with_policy(base_policy())
  let new =
    settings_types.SettingsDatum { current: old.current, next: Some(next), next_apply: Some(now + window + delay) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [settings_in(old)],
      outputs: [settings_out(new, nft_value())],
      validity_range: interval.between(now, now + window),
      extra_signatories: [proposer],
    }
  spend(Propose { out_ix: 0 }, old, tx)
}

test propose_invalid_policy_rejected() fail {
  let next: Data =
    AegisPolicy { ..base_policy(), escalation_threshold: 0 }
  let old = datum_with_policy(base_policy())
  let new =
    settings_types.SettingsDatum { current: old.current, next: Some(next), next_apply: Some(now + window + delay) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [settings_in(old)],
      outputs: [settings_out(new, nft_value())],
      validity_range: interval.between(now, now + window),
      extra_signatories: [proposer],
    }
  spend(Propose { out_ix: 0 }, old, tx)
}

test propose_by_non_proposer_rejected() fail {
  let next: Data = AegisPolicy { ..base_policy(), paused: True }
  let old = datum_with_policy(base_policy())
  let new =
    settings_types.SettingsDatum { current: old.current, next: Some(next), next_apply: Some(now + window + delay) }
  let tx =
    Transaction {
      ..placeholder,
      inputs: [settings_in(old)],
      outputs: [settings_out(new, nft_value())],
      validity_range: interval.between(now, now + window),
      extra_signatories: [attacker],
    }
  spend(Propose { out_ix: 0 }, old, tx)
}

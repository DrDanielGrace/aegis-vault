# AegisVault — protocol specification

## Overview

**AegisVault** is an on-chain guardrail smart wallet and treasury for
autonomous AI agents. A Treasury Admin deploys a `smart_wallet` (from
ContractsLibrary v0.2.0) that an AI agent can spend from — but every spend
must additionally satisfy a stack of delegated withdraw-0 validators
("spenders") that enforce guardrails the agent cannot bypass, even if its
signing key is fully compromised:

- **Confirmation-of-Payee allowlist** — funds may only flow to whitelisted
  payee credentials. Any other address may not gain *any* value in the
  transaction, not even 1 lovelace or 1 native token (fee-payer change is
  permitted because it nets to ≤ 0).
- **Tiered guardian escalation** — spends at or above an
  `escalation_threshold` require the Guardian's signature in the same
  transaction.
- **Rolling spending-period cap** — cumulative outflow per fixed interval is
  bounded (ContractsLibrary `lovelace_spending_period_limit`).
- **Transaction fee cap** — `fee_cap` bounds the fee so a compromised agent
  cannot drain the wallet via fees.
- **Hash-chained, intent-committed audit trail** — every spend must publish a
  32-byte "intent hash" and advance an on-chain hash chain
  (`aegis_audit_spender`), giving a tamper-evident, replayable record of what
  the agent claimed to be doing when it spent.
- **Asymmetric circuit breaker** — the Guardian can flip `paused` to `True`
  immediately (0-delay `EmergencyPause`), but can *never* unpause: unpausing
  requires the normal timelocked Admin proposal flow.

### Design rationale

The pattern for AI-agent custody on Cardano is "smart wallet + delegated
withdrawal validators." A base M-of-N signing policy (WalletConfig) alone
trusts the agent key entirely; delegates compose *orthogonal* checks that no
single keyholder controls. AegisVault composes two library spenders with two
custom ones so that a stolen agent key yields at most: bounded spend to
whitelisted payees within the period cap, below the lifetime cap, fully
audited, and instantly pausable by the Guardian.

## Actors

| Actor | Role |
|---|---|
| **Treasury Admin** | Deploys the vault, controls `propose_auth`/`apply_auth` on the WalletConfig and on the policy settings; the only actor who can change payees, threshold, guardian — subject to `apply_delay`. |
| **Autonomous Agent** | Holds the agent signing key; satisfies the WalletConfig floor for day-to-day spends. Cannot exceed the guardrails no matter what it signs. |
| **Guardian** | Independent key with two powers: co-sign escalated spends, and `EmergencyPause` the policy instantly. Cannot spend, unpause, or alter the policy. |
| **Approved Payees** | Credentials on `allowed_payees` (e.g. vendors). |
| **Locker / Beneficiary** | A vesting `linear_vesting` lock streams treasury funds into the wallet over time via a single atomic claim+deposit transaction. |

## Assets

| Asset | Purpose |
|---|---|
| **Wallet NFT** | One-shot NFT (from `smart_wallet` mint, seeded by a UTxO) marking the unique wallet UTxO. Wallet in/out accounting keys on `payment_credential == wallet && has_nft(...)`. |
| **Config Settings NFT** | Marks the WalletConfig `settings` UTxO (ContractsLibrary `settings`) holding the M-of-N `WalletConfig`. Read as a reference input by every wallet spend. |
| **Policy Settings NFT** | Marks the `aegis_policy_settings` UTxO holding the live `AegisPolicy`. Read as a reference input by `aegis_guard_spender`. |

## Composed ContractsLibrary v0.2.0 contracts

| Contract | Role in AegisVault |
|---|---|
| `smart_wallet` | The wallet itself: requires the WalletConfig M-of-N floor *and* invokes every registered spender/depositor as a withdraw-0 script; checks NFT continuation and datum evolution. |
| `settings` (reference instance) | Holds the `WalletConfig` (`members`/`threshold` M-of-N base floor) as `SettingsDatum{current,next,next_apply}`; updates are timelocked propose/apply (`apply_delay`) or `close` (auth-gated teardown). |
| `linear_vesting` | Treasury funding: ADA locked under a linear schedule; claims route atomically into the wallet. |
| `lovelace_spending_period_limit` | Stateful spender: bounds total outflow per rolling interval (our E2E: 20 ADA / 2-minute period). |
| `fee_cap` | Stateless spender (marker `0`): `tx.fee <= max_fee` (5 ADA in E2E). |

`aegis_guard_spender` and `aegis_audit_spender` are our custom stateless and
stateful spenders, registered alongside the library ones at wallet mint.

## Custom validators

All three are Plutus V3 Aiken multivalidators in
`on-chain/validators/`, sharing types from `on-chain/lib/aegis/types.ak`.

### Shared types (`aegis/types.ak`)

```text
AegisPolicy = Constr 0
  [ paused:                Bool          -- Constr1 = True / Constr0 = False
  , escalation_threshold:  Lovelace      -- > 0
  , guardian:              Credential
  , allowed_payees:        List<Credential>  -- nonempty, unique
  ]

PolicySpendRedeemer =
    Propose         { out_ix }   -- Constr 0  (matches settings SpendRedeemer)
  | Apply           { out_ix }   -- Constr 1  (matches)
  | Close                        -- Constr 2  (matches)
  | EmergencyPause  { out_ix }   -- Constr 3  (AegisVault extension)

AuditState = Constr 0
  [ seq:              Int        -- monotonically +1 per spend
  , tip_hash:         ByteArray  -- 32B chain tip; "" initially
  , total_spent:      Lovelace   -- cumulative
  , last_intent_hash: ByteArray  -- 32B per spend
  ]
```

`compute_audit_tip(prev_tip, intent_hash, outflow)` =
`blake2b_256( prev_tip ‖ intent_hash ‖ outflow_u64be )`
where `outflow_u64be` is the 8-byte big-endian unsigned encoding of the
transaction's net wallet lovelace outflow. The off-chain SDK reproduces these
bytes exactly (`computeAuditTipHex`), so an off-chain replay yields the same
tip.

### `aegis_policy_settings`

Parameterized by `(seed_utxo, propose_auth, apply_auth, apply_delay,
settings_token_name)`. A `settings`-family multivalidator whose `current`
data is an `AegisPolicy`.

- **mint** — delegates to `settings/reference.reference_mint` with
  `validate_aegis_policy` as the initial-datum gate: one-shot by
  `seed_utxo`, NFT named `settings_token_name`, continuation inline datum is
  `SettingsDatum{current: AegisPolicy, next: None, next_apply: None}` and
  `validate_aegis_policy` must hold (`threshold > 0`, nonempty unique payees).
- **spend `Propose`/`Apply`/`Close`** — delegates to
  `settings/reference.reference_spend` with `validate_aegis_policy` validating
  every proposed `next` value. `Apply` enforces `apply_delay` between
  `next_apply` and the tx's validity lower bound (the Admin's timelock).
- **spend `EmergencyPause { out_ix }`** — the asymmetric circuit breaker:
  1. `old_policy.paused == False` (pausing twice fails).
  2. `authorization.is_authorized(old_policy.guardian, extra_signatories,
     withdrawals)` — only the Guardian can pause.
  3. The continuation output at `out_ix` must carry the NFT and
     `SettingsDatum` where `new_policy == old_policy{ paused: True }`,
     `next`/`next_apply` unchanged.

  The Guardian can therefore **only** pause — never unpause, rotate itself,
  widen payees, lower the threshold, or cancel a pending Admin proposal.
  Unpausing is deliberately slow: it requires the Admin's timelocked
  propose→apply path (the delay *is* the security property — a paused wallet
  stays paused for at least `apply_delay`).

### `aegis_guard_spender` — guardrail withdraw-0

Parameterized by `(wallet, wallet_token_name, policy_settings_policy,
policy_settings_token_name)`. Stateless (canonical data marker `0`).

- **publish** — `withdrawal.reference_publish(..., Spender,
  stateless_data_valid)`: registration only while spending from the
  NFT-marked wallet; unregister allowed when removed/re-registered.
- **withdraw** — on every wallet spend:
  1. Read `SettingsDatum` off the reference input carrying the policy
     settings NFT; decode `policy: AegisPolicy = datum.current`.
  2. `!policy.paused` — the live circuit breaker.
  3. `non_allowlisted_no_net_gain(tx, wallet, policy.allowed_payees)` — for
     every output credential that is neither the wallet nor allowlisted:
     `out_ada <= in_ada` AND `out_qty <= in_qty` per `(policy_id, asset)`.
  4. `outflow = wallet_net_lovelace_outflow(tx, wallet, wallet_token_name)`;
     require `outflow < escalation_threshold || is_authorized(guardian, ...)`.

### `aegis_audit_spender` — audit withdraw-0

Parameterized by `(wallet, wallet_token_name, lifetime_cap)`. Stateful:
its `AuditState` lives in the wallet datum's `spenders` map entry keyed by
this script's hash.

- **publish** — `reference_publish` with `lifetime_cap > 0 &&
  initial_audit_state_valid(data)` (`seq=0`, empty tip, `total_spent=0`).
- **withdraw** — reads old state from the wallet input and required new state
  from the wallet output, computes `outflow`, and requires:
  - `outflow > 0` (audit entries only on real spends)
  - `len(new.last_intent_hash) == 32`
  - `new.seq == old.seq + 1`
  - `new.total_spent == old.total_spent + outflow`
  - `new.total_spent <= lifetime_cap`
  - `new.tip_hash == compute_audit_tip(old.tip_hash,
    new.last_intent_hash, outflow)`

## State transitions

```text
Deploy:      launch WalletConfig settings  ─▶ launch aegis_policy_settings
             (paused=False)                ─▶ mint smart_wallet NFT with
             4 spenders registered          ─▶ fund via atomic vesting claim
Spend:       wallet UTxO ─▶ wallet UTxO'    datum.spenders[audit] advances
             (M-of-N sigs + all spenders    seq/tip/total; spenders[period]
             withdraw-0 pass)               acc_spend += outflow
Escalated:   as Spend + guardian sig        outflow >= threshold
Pause:       policy UTxO ─▶ policy UTxO'    paused: False → True, guardian-sig,
             (EmergencyPause)               0 delay, pending proposals preserved
Unpause:     Admin propose ─▶ wait          timelocked; EmergencyPause can't
             apply_delay ─▶ Admin apply     do it
Close:       close settings + wallet        auth-gated; scripts unregistered
```

## Invariants

1. **Allowlist completeness:** for every credential `c` appearing in tx
   outputs where `c ∉ {wallet} ∪ allowed_payees`: `out_ada(c) ≤ in_ada(c)`
   and `out_qty(c,p,a) ≤ in_qty(c,p,a)` for all assets `(p,a)`.
2. **Escalation:** `outflow ≥ escalation_threshold ⟹ guardian ∈
   (extra_signatories ∪ withdrawal credentials)`.
3. **Pause:** `policy.paused = True ⟹` no wallet spend validates.
4. **Audit chain:** `seq` is `+1` per spend; `tip_hash =
   fold(compute_audit_tip)`; `total_spent` is the exact cumulative outflow;
   `total_spent ≤ lifetime_cap` forever.
5. **Asymmetric pause:** `paused` can only go `True` via EmergencyPause and
   only `False` via timelocked Admin apply. The Guardian can never unpause.
6. **Timelock integrity:** `EmergencyPause` preserves `next`/`next_apply` —
   pending Admin proposals survive a pause.

## Threat model & mitigations

| Threat | Mitigation |
|---|---|
| **Compromised agent key** | M-of-N alone is insufficient, so all guardrails are validator-enforced: allowlist, period cap, fee cap, lifetime cap, audit chain. Worst case is bounded spend to whitelisted payees until paused. |
| **Payee substitution** | `non_allowlisted_no_net_gain` checks *net* per-credential flow, so the agent cannot route funds to itself (e.g. via a change-looking output) or interpose an address between wallet and payee. |
| **Fee-payer change siphoning** | Same net-flow rule: a co-signer paying the fee gets change back (out ≤ in allowed) but can never *gain* value. |
| **Replay / audit forgery** | `tip_hash` chains every spend to the previous; `seq` increments and `last_intent_hash` is committed on-chain. Off-chain `verifyAuditChain` detects any inserted/removed/reordered entry. `outflow > 0` prevents padding. |
| **Runaway cumulative spend** | `lovelace_spending_period_limit` bounds per-period outflow and `lifetime_cap` bounds the wallet's total lifetime spend. |
| **Active attack / policy corruption** | Guardian `EmergencyPause` is 0-delay and cannot be countermanded by the agent; unpausing requires the Admin's `apply_delay` timelock, giving a review window. |
| **Guardian griefing** | Pause is asymmetric: the Guardian cannot unpause, redirect funds, or self-escalate; a stuck Guardian costs liveness, never funds. |

## Off-chain transaction surface (`off-chain/`)

The TypeScript SDK composes the library's parts builders:

- `aegisPolicySettingsScript` / `aegisGuardSpenderScript` /
  `aegisAuditSpenderScript` — parameterized scripts from the bundled
  blueprint.
- `emergencyPauseParts` — builds the 0-delay pause tx.
- `aegisSpendParts` — `walletSpendParts` + policy reference input + automatic
  next-period/next-audit-state computation + automatic guardian co-signer on
  escalation.
- `claimVestingIntoVaultParts` — one atomic tx: `claimParts` releases vested
  ADA and `walletDepositParts` deposits it into the wallet.
- `verifyAuditChain` / `replayAuditChain` — off-chain audit verification
  reproducing the on-chain tip byte-for-byte.

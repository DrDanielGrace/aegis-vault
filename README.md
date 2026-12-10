# AegisVault

**On-chain guardrail smart wallet & treasury for autonomous AI agents on Cardano.**

AegisVault lets software agents transact unattended — autonomously paying vendors,
rebalancing treasuries, and settling `x402` machine-commerce invoices — while Plutus V3
validators make treasury-draining transactions mathematically impossible. Policies are
enforced by the ledger itself, not by an off-chain relayer that can be bypassed.

- **Live Command Center:** https://hackathon.creativegrace.tech/devX
- **Team:** Daniel Grace — Creative Grace (solo builder)
- **Hackathon:** Cardano DevX Hackathon
- **Spec:** [`spec/aegis-vault.md`](spec/aegis-vault.md) · **Pitch:** [`pitch/AegisVault-Pitch.pdf`](pitch/AegisVault-Pitch.pdf)

## Why it exists

Autonomous agents and DAO ops bots must hold signing keys to transact. A raw key means
one prompt injection, leaked mnemonic, or compromised host drains everything — and
multisigs are too slow for micropayment-frequency operations. AegisVault inserts a
programmatic policy layer between the agent and the money: the wallet spends only when
every guardrail withdraws `True` on-chain.

## Architecture

```mermaid
flowchart LR
    AG[AI Agent<br/>key: agent] -->|spend request| W[smart_wallet UTxO]
    W --> G[aegis_guard_spender]
    W --> A[aegis_audit_spender]
    W --> P[lovelace_spending_period_limit]
    W --> F[fee_cap]
    G -->|reads| S[aegis_policy_settings<br/>NFT state UTxO]
    GU[Guardian<br/>key: guardian] -->|EmergencyPause /<br/>escalation co-sign| S
    V[linear_vesting] -->|atomic claim| W
    W -->|allowlisted net outflow| VENDOR[vendor]
```

All spenders attach via the **withdraw-0 pattern** (stake-credential scripts): a single
spend of the vault invokes guard, audit, period-limit, and fee-cap checks in one
transaction — zero conflicts, deterministic cost, evaluated before submission.

### Composed from ContractsLibrary v0.2.0

Both `contracts-library-aiken` v0.2.0 (on-chain) and `@contracts-library/meshjs` v0.2.0
(off-chain) provide:

| Component | Role |
|---|---|
| `smart_wallet` | Vault UTxO holding treasury + wallet NFT; spend gated by withdraw-0 spenders |
| `settings` | NFT-locked `{current, next, next_apply}` state machine with propose/apply auth |
| `linear_vesting` | Timelocked vesting with beneficiary claim + locker recovery |
| `lovelace_spending_period_limit` | Rolling per-period outflow cap (20 ₳ / 1h) |
| `fee_cap` | Maximum transaction fee bound (5 ₳) |

### Built new for this hackathon

| Component | What it adds |
|---|---|
| `aegis_policy_settings` | Typed policy validator + **0-delay Guardian `EmergencyPause`** (circuit breaker) |
| `aegis_guard_spender` | Live pause check, **net-outflow confirmation-of-payee** allowlist (self-returning change can't mask a siphon), tiered Guardian escalation above 10 ₳ |
| `aegis_audit_spender` | Stateful on-chain **Blake2b-256 hash-chained audit trail** — every spend appends a 32-byte intent commitment; lifetime cap (50 ₳) |
| CIP-33 architecture | All 4 spenders deployed as reference scripts — cheap recurring agent settlements |
| `claimVestingIntoVault` | Atomic single-transaction vesting claim → vault deposit |
| `aegis_properties.test.ak` | 5 property-based fuzz suites × 100 runs (500 checks) on top of 38 unit tests |
| Red-Team Simulator | 7 attack/happy-path scenarios evaluated against the real compiled Plutus V3 via `OfflineEvaluatorScalus` |
| x402 gateway | HTTP 402 challenge → on-chain verified receipt for agent micropayments |
| Command Center | Live Preprod telemetry, 15 s auto-sync, tx feed, CIP-30 wallet actions |

## Live Cardano Preprod Deployment

Deployed `2026-12-10` via [`off-chain/src/deploy-preprod.ts`](off-chain/src/deploy-preprod.ts)
(record: [`deployment/preprod.json`](deployment/preprod.json), provider: Demeter).
All links open on [preprod.cardanoscan.io](https://preprod.cardanoscan.io).

### Deployed contracts

| Component | Script Address | Policy ID / Script Hash | CIP-33 Ref UTxO |
|---|---|---|---|
| Smart Wallet (vault) | [`addr_test1wp4st4kc47tfy7kft68awzvjq8shk54x0efm4a0xx9tq4wsunrtsz`](https://preprod.cardanoscan.io/address/addr_test1wp4st4kc47tfy7kft68awzvjq8shk54x0efm4a0xx9tq4wsunrtsz) | `6b05d6d8af96927ac95e8fd7099201e17b52a67e53baf5e631560aba` | — |
| WalletConfig settings | [`addr_test1wpx27uj07y697qle5nwt308ldpul90r4evrl5y8c80a9ysqj7hg99`](https://preprod.cardanoscan.io/address/addr_test1wpx27uj07y697qle5nwt308ldpul90r4evrl5y8c80a9ysqj7hg99) | `4caf724ff1345f03f9a4dcb8bcff6879f2bc75cb07fa10f83bfa5240` | — |
| Aegis Policy settings | [`addr_test1wqwdf4eexffey43fnud58zwjqnkxhurtax489vrkf4w9hgs0ta4hs`](https://preprod.cardanoscan.io/address/addr_test1wqwdf4eexffey43fnud58zwjqnkxhurtax489vrkf4w9hgs0ta4hs) | `1cd4d73932539256299f1b4389d204ec6bf06be9aa72b0764d5c5ba2` | — |
| Linear vesting | [`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`](https://preprod.cardanoscan.io/address/addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq) | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` | — |
| Guard spender | [`stake_test17pt3jhgw86tszcln83c90hgmpyy53cuz7h2nsrt2479yldsy7sxf4`](https://preprod.cardanoscan.io/stakeAddress/stake_test17pt3jhgw86tszcln83c90hgmpyy53cuz7h2nsrt2479yldsy7sxf4) | `57195d0e3e970163f33c7057dd1b090948e382f5d5380d6aaf8a4fb6` | `e76b7cedf391b5157e56ebc16e6b4c2214444adddad5039eadca378bf168c0cd#0` |
| Audit spender | [`stake_test17ze6g2gypxtvh643zfy39s6tu4lg86n3gv4g2t8fq56jq5qell50c`](https://preprod.cardanoscan.io/stakeAddress/stake_test17ze6g2gypxtvh643zfy39s6tu4lg86n3gv4g2t8fq56jq5qell50c) | `b3a429040996cbeab1124912c34be57e83ea71432a852ce905352050` | `e76b7cedf391b5157e56ebc16e6b4c2214444adddad5039eadca378bf168c0cd#1` |
| Period-limit spender | [`stake_test17pndfk04qgvddaml9n5wvk0jnea4m3xwq7e8hfngk2wxqas765rml`](https://preprod.cardanoscan.io/stakeAddress/stake_test17pndfk04qgvddaml9n5wvk0jnea4m3xwq7e8hfngk2wxqas765rml) | `66d4d9f50218d6f77f2ce8e659f29e7b5dc4ce07b27ba668b29c6076` | `6ba760abe3bfb28b165da5c0334b52ef9bb623326664009f659fb750d0730ec2#0` |
| Fee-cap spender | [`stake_test17p85f6cenax8282rvcfngj9w92ux9kv23yhvlpah49hy25ctmt260`](https://preprod.cardanoscan.io/stakeAddress/stake_test17p85f6cenax8282rvcfngj9w92ux9kv23yhvlpah49hy25ctmt260) | `4f44eb199f4c751d4366133448ae2ab862d98a892ecf87b7a96e4553` | `6ba760abe3bfb28b165da5c0334b52ef9bb623326664009f659fb750d0730ec2#1` |

### Proof transactions (all live)

| Step | Tx |
|---|---|
| Launch WalletConfig settings | [`e2f49948…`](https://preprod.cardanoscan.io/transaction/e2f49948e1b3accb6353ebc47a48f9c2e0fa7e96dde4682c81df3f91fe7e112a) |
| Launch aegis_policy_settings | [`b9dfd294…`](https://preprod.cardanoscan.io/transaction/b9dfd294ed9fa97eaced710f5e2b41d3143841676028d9a7790ed6527d278e8f) |
| Deploy ref scripts (2 txs) | [`e76b7ced…`](https://preprod.cardanoscan.io/transaction/e76b7cedf391b5157e56ebc16e6b4c2214444adddad5039eadca378bf168c0cd) · [`6ba760ab…`](https://preprod.cardanoscan.io/transaction/6ba760abe3bfb28b165da5c0334b52ef9bb623326664009f659fb750d0730ec2) |
| Mint vault + register spenders | [`8a480e84…`](https://preprod.cardanoscan.io/transaction/8a480e8410750c0b267a43db750e9fd62d450e1b250f80123c88fe6196b03f62) |
| Lock 30 ₳ vesting | [`0a6b5cb0…`](https://preprod.cardanoscan.io/transaction/0a6b5cb00c4ed8ff89fb2411c992f4e51804642bb66b1b3dda877401dd3b9dff) |
| Atomic vesting → vault claim | [`0e2d2308…`](https://preprod.cardanoscan.io/transaction/0e2d2308a6c58567e6d0ed62c892449cf3970f8ccf2e48ad5c666b51d43bae94) |
| Autonomous 4 ₳ agent spend | [`08fde324…`](https://preprod.cardanoscan.io/transaction/08fde3247343ef8c3a316c0415f2d7df9a3536668c8bc894cb19e5d60b9502f9) |
| Escalated 12 ₳ guardian spend | [`b84e30c8…`](https://preprod.cardanoscan.io/transaction/b84e30c8372a8041655f4ecf4353de21fa962ff3d8e589da859fc8e7018c8e15) |
| 0-delay EmergencyPause | [`92afc011…`](https://preprod.cardanoscan.io/transaction/92afc01105629afff766eb05dd71de595ca5e148e9950b05320348f1c946ebc6) |
| Timelocked propose-unpause | [`9215fa10…`](https://preprod.cardanoscan.io/transaction/9215fa10659639ab9357ba9ec22d27884d5712a6cbc7af7b68749e35cabb4d58) |

The vault is left **live and inspectable**: paused by the guardian proof, with a
pending unpause proposal sitting on-chain. The two audit entries (seq 1–2, Blake2b-256
hash-chained, 16 ₳ total outflow) verify end-to-end via `GET /api/vault/state`.

### Actor key hashes

`admin ae6b05c0…` · `agent ee47c6b6…` · `guardian e4281c21…` · `vendor 9c314145…`
(vendor address `addr_test1vzwrzs…qlt67fy` — the x402 payee)

## Quick Start

```bash
just build            # Aiken → blueprint/plutus.json, MeshJS tsc, Vite UI
just test             # 538 on-chain checks + off-chain suite + Plutus V3 red-team + 12-scenario E2E
just deploy-preprod   # deploy + prove the vault live on Cardano Preprod
just frontend         # Command Center → http://localhost:4173 (also serves /devX)
just clean
```

- **`just test`** = `just test-on-chain` (38 unit + 5×100 fuzz = **538 checks**) +
  `just test-off-chain` (21 unit/integration tests) + `just test-frontend` (7 real
  Plutus V3 red-team scenarios + x402). `just test-integration` runs the full
  ephemeral Yaci DevKit E2E (12/12 scenarios).
- **`just deploy-preprod`** needs `MNEMONIC` plus one provider key
  (`DEMETER_API_KEY` preferred, or `BLOCKFROST_API_KEY` / `KOIOS_API_KEY`) —
  see [`off-chain/.env.example`](off-chain/.env.example). `--dry-run` validates
  env + connectivity without spending.
- **`just frontend`** reads `frontend/.env[.local]`, then `../off-chain/.env.local`
  as fallback — see [`frontend/.env.example`](frontend/.env.example). Demeter is the
  default provider; Blockfrost / Koios / custom URLs are selectable in-UI.
  `GET /api/vault/state` returns live `chainTip`, labeled `liveTxs`, and a verified
  on-chain audit chain; `GET /api/x402/intelligence` issues an HTTP 402 challenge and
  verifies any paying tx via `?txHash=` (e.g. the autonomous spend above).

## Layout

```
aegis-vault/
├── Justfile                 # build / test / deploy-preprod / frontend
├── on-chain/                # Aiken validators + 38 unit tests + fuzz properties
├── off-chain/               # MeshJS SDK + deploy-preprod + integration suites
├── frontend/                # Vite/React Command Center + Node API (red-team, x402, live sync)
├── devnet/                  # Yaci DevKit local chain
├── deployment/preprod.json  # Live Preprod deployment record
├── blueprint/               # CIP-57 blueprint (build artifact)
├── spec/aegis-vault.md      # Protocol specification
└── pitch/AegisVault-Pitch.pdf
```

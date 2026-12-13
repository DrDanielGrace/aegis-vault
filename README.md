# AegisVault

**On-chain guardrail smart wallet and treasury for autonomous AI agents on Cardano, starting with Travel, Aviation, and Aerospace Ops.**

AegisVault lets everyday travelers and autonomous operations teams give an AI agent a real spending wallet with hard rules enforced by Plutus V3 validators on Cardano. Small routine spends (like x402 live FAA delay alerts, aviation weather, or orbital telemetry) execute automatically under 10 ADA; big spends (like emergency hotel or flight rebooking) require Guardian co-signature; unapproved addresses are blocked on-chain; and a 0-delay Guardian `EmergencyPause` freezes the wallet in one block.

- **Live Command Center:** https://hackathon.creativegrace.tech/devX
- **Team:** Daniel Grace (Creative Grace, solo builder)
- **Hackathon:** Cardano DevX Hackathon
- **Spec:** [`spec/aegis-vault.md`](spec/aegis-vault.md) · **Pitch:** [`pitch/AegisVault-Pitch.pdf`](pitch/AegisVault-Pitch.pdf)

## Why it exists and who uses it

- **Daily users (AI Travel & Flight-Disruption Wallet):** When a flight gets delayed or cancelled during an FAA Ground Stop or storm, you want your AI travel agent to buy live delay alerts, lounge access, or emergency rebooking while you are in the air or asleep. Nobody wants to hand an AI a raw credit card or raw private key. AegisVault lets any user fund a trip budget (or monthly allowance streamed via `linear_vesting`), cap hourly and lifetime spend, whitelist trusted vendors, require a tap-to-approve Guardian signature above 10 ADA, and freeze the wallet in one click after landing.
- **Enterprise & Aerospace Fleets (B2B SaaS):** The exact same on-chain protocol secures corporate travel budgets, charter aviation ops, drone delivery fleets, and satellite ground-station networks where software agents pay APIs and suppliers 24/7.
- **Why Cardano (not Stripe or EVM):** Virtual cards are locked out of most countries and charge 2.9% + $0.30 (killing $0.10 to $2.00 x402 agent micropayments). On Ethereum or Solana, a looping AI agent pays real gas on every reverted transaction and faces ERC-20 `approve()` drain risks. On Cardano's eUTxO model, Plutus V3 guardrails evaluate deterministically **before** submission (rejected agent spends cost $0), and `aegis_guard_spender` checks exact net input-vs-output value flow across every address in one atomic transaction.

## Architecture

```mermaid
flowchart LR
    AG[AI Travel / Fleet Agent<br/>key: agent] -->|spend request| W[smart_wallet UTxO]
    W --> G[aegis_guard_spender]
    W --> A[aegis_audit_spender]
    W --> P[lovelace_spending_period_limit]
    W --> F[fee_cap]
    G -->|reads| S[aegis_policy_settings<br/>NFT state UTxO]
    GU[User / Flight-Director Guardian<br/>key: guardian] -->|EmergencyPause /<br/>escalation co-sign| S
    V[linear_vesting] -->|atomic claim| W
    W -->|allowlisted net outflow| VENDOR[approved travel / telemetry vendor]
```

All spenders attach through the **withdraw-0 pattern** (stake-credential scripts). A single vault spend runs guard, audit, period-limit, and fee-cap checks together in one transaction with deterministic pre-flight validation.

### Composed from ContractsLibrary v0.2.0

Both `contracts-library-aiken` v0.2.0 (on-chain) and `@contracts-library/meshjs` v0.2.0 (off-chain) provide:

| Component | Role |
|---|---|
| `smart_wallet` | Vault UTxO holding treasury + wallet NFT; spend gated by withdraw-0 spenders |
| `settings` | NFT-locked `{current, next, next_apply}` state machine with propose/apply auth |
| `linear_vesting` | Timelocked vesting with beneficiary claim + locker recovery (streams trip/fleet runway) |
| `lovelace_spending_period_limit` | Rolling per-period outflow cap (20 ADA / 1h) |
| `fee_cap` | Maximum transaction fee bound (5 ADA) |

### Built new for this hackathon

| Component | What it adds |
|---|---|
| `aegis_policy_settings` | Typed policy validator + **0-delay Guardian `EmergencyPause`** (circuit breaker) |
| `aegis_guard_spender` | Live pause check, **net-outflow confirmation-of-payee** allowlist (self-returning change cannot hide a siphon), tiered Guardian escalation at or above 10 ADA |
| `aegis_audit_spender` | Stateful on-chain **Blake2b-256 hash-chained audit trail** where every spend commits a 32-byte intent hash; 50 ADA lifetime cap |
| CIP-33 reference scripts | All 4 spenders deployed as reference scripts to keep recurring agent settlements cheap |
| `claimVestingIntoVault` | Single atomic transaction that claims vested ADA directly into the vault |
| `aegis_properties.test.ak` | 5 property-based fuzz suites x 100 runs (500 checks) on top of 38 unit tests |
| Live Aviation & Space Ops Feed | Real live FAA NAS airport delays, Launch Library 2 upcoming orbital launches, and Aviation Weather Center METAR hashed with Blake2b-256 (`GET /api/aerospace/feed`) for direct on-chain intent commitment |
| Plutus V3 Red-Team & Sandbox | 7 preset attack/happy-path proofs plus an interactive sandbox with 1-click Travel & Aerospace presets (`Flight-Alert x402`, `Emergency Rebook`, `Fake Booking Phish`, `FAA Ground Stop Freeze`) running the real compiled Plutus V3 scripts via `OfflineEvaluatorScalus` |
| x402 payment gateway | HTTP 402 challenge verified live against Cardano Preprod (`HTTP 402 -> HTTP 200`), unlocking live FAA + orbital launch telemetry and DeFi risk signals |
| Command Center (`/devX`) | Editorial SaaS Flight Deck with 7 workspace views, animated radial cap gauges, `<5ms` pre-warmed API cache, 15s live Preprod sync, CIP-30 wallet actions, and DevX Quickstart (MeshJS / cURL / MCP) |

## Live Cardano Preprod Deployment

Deployed `2026-12-10` via [`off-chain/src/deploy-preprod.ts`](off-chain/src/deploy-preprod.ts) (record: [`deployment/preprod.json`](deployment/preprod.json), provider: Demeter). All links open on [preprod.cardanoscan.io](https://preprod.cardanoscan.io).

### Deployed contracts

| Component | Script Address | Policy ID / Script Hash | CIP-33 Ref UTxO |
|---|---|---|---|
| Smart Wallet (vault) | [`addr_test1wp4st4kc47tfy7kft68awzvjq8shk54x0efm4a0xx9tq4wsunrtsz`](https://preprod.cardanoscan.io/address/addr_test1wp4st4kc47tfy7kft68awzvjq8shk54x0efm4a0xx9tq4wsunrtsz) | `6b05d6d8af96927ac95e8fd7099201e17b52a67e53baf5e631560aba` | N/A |
| WalletConfig settings | [`addr_test1wpx27uj07y697qle5nwt308ldpul90r4evrl5y8c80a9ysqj7hg99`](https://preprod.cardanoscan.io/address/addr_test1wpx27uj07y697qle5nwt308ldpul90r4evrl5y8c80a9ysqj7hg99) | `4caf724ff1345f03f9a4dcb8bcff6879f2bc75cb07fa10f83bfa5240` | N/A |
| Aegis Policy settings | [`addr_test1wqwdf4eexffey43fnud58zwjqnkxhurtax489vrkf4w9hgs0ta4hs`](https://preprod.cardanoscan.io/address/addr_test1wqwdf4eexffey43fnud58zwjqnkxhurtax489vrkf4w9hgs0ta4hs) | `1cd4d73932539256299f1b4389d204ec6bf06be9aa72b0764d5c5ba2` | N/A |
| Linear vesting | [`addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq`](https://preprod.cardanoscan.io/address/addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq) | `22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1` | N/A |
| Guard spender | [`stake_test17pt3jhgw86tszcln83c90hgmpyy53cuz7h2nsrt2479yldsy7sxf4`](https://preprod.cardanoscan.io/stakeAddress/stake_test17pt3jhgw86tszcln83c90hgmpyy53cuz7h2nsrt2479yldsy7sxf4) | `57195d0e3e970163f33c7057dd1b090948e382f5d5380d6aaf8a4fb6` | `e76b7cedf391b5157e56ebc16e6b4c2214444adddad5039eadca378bf168c0cd#0` |
| Audit spender | [`stake_test17ze6g2gypxtvh643zfy39s6tu4lg86n3gv4g2t8fq56jq5qell50c`](https://preprod.cardanoscan.io/stakeAddress/stake_test17ze6g2gypxtvh643zfy39s6tu4lg86n3gv4g2t8fq56jq5qell50c) | `b3a429040996cbeab1124912c34be57e83ea71432a852ce905352050` | `e76b7cedf391b5157e56ebc16e6b4c2214444adddad5039eadca378bf168c0cd#1` |
| Period-limit spender | [`stake_test17pndfk04qgvddaml9n5wvk0jnea4m3xwq7e8hfngk2wxqas765rml`](https://preprod.cardanoscan.io/stakeAddress/stake_test17pndfk04qgvddaml9n5wvk0jnea4m3xwq7e8hfngk2wxqas765rml) | `66d4d9f50218d6f77f2ce8e659f29e7b5dc4ce07b27ba668b29c6076` | `6ba760abe3bfb28b165da5c0334b52ef9bb623326664009f659fb750d0730ec2#0` |
| Fee-cap spender | [`stake_test17p85f6cenax8282rvcfngj9w92ux9kv23yhvlpah49hy25ctmt260`](https://preprod.cardanoscan.io/stakeAddress/stake_test17p85f6cenax8282rvcfngj9w92ux9kv23yhvlpah49hy25ctmt260) | `4f44eb199f4c751d4366133448ae2ab862d98a892ecf87b7a96e4553` | `6ba760abe3bfb28b165da5c0334b52ef9bb623326664009f659fb750d0730ec2#1` |

### Proof transactions (all live)

| Step | Tx |
|---|---|
| Launch WalletConfig settings | [`e2f49948...`](https://preprod.cardanoscan.io/transaction/e2f49948e1b3accb6353ebc47a48f9c2e0fa7e96dde4682c81df3f91fe7e112a) |
| Launch aegis_policy_settings | [`b9dfd294...`](https://preprod.cardanoscan.io/transaction/b9dfd294ed9fa97eaced710f5e2b41d3143841676028d9a7790ed6527d278e8f) |
| Deploy ref scripts (2 txs) | [`e76b7ced...`](https://preprod.cardanoscan.io/transaction/e76b7cedf391b5157e56ebc16e6b4c2214444adddad5039eadca378bf168c0cd) · [`6ba760ab...`](https://preprod.cardanoscan.io/transaction/6ba760abe3bfb28b165da5c0334b52ef9bb623326664009f659fb750d0730ec2) |
| Mint vault + register spenders | [`8a480e84...`](https://preprod.cardanoscan.io/transaction/8a480e8410750c0b267a43db750e9fd62d450e1b250f80123c88fe6196b03f62) |
| Lock 30 ADA vesting | [`0a6b5cb0...`](https://preprod.cardanoscan.io/transaction/0a6b5cb00c4ed8ff89fb2411c992f4e51804642bb66b1b3dda877401dd3b9dff) |
| Atomic vesting -> vault claim | [`0e2d2308...`](https://preprod.cardanoscan.io/transaction/0e2d2308a6c58567e6d0ed62c892449cf3970f8ccf2e48ad5c666b51d43bae94) |
| Autonomous 4 ADA agent spend | [`08fde324...`](https://preprod.cardanoscan.io/transaction/08fde3247343ef8c3a316c0415f2d7df9a3536668c8bc894cb19e5d60b9502f9) |
| Escalated 12 ADA guardian spend | [`b84e30c8...`](https://preprod.cardanoscan.io/transaction/b84e30c8372a8041655f4ecf4353de21fa962ff3d8e589da859fc8e7018c8e15) |
| 0-delay EmergencyPause | [`92afc011...`](https://preprod.cardanoscan.io/transaction/92afc01105629afff766eb05dd71de595ca5e148e9950b05320348f1c946ebc6) |
| Timelocked propose-unpause | [`9215fa10...`](https://preprod.cardanoscan.io/transaction/9215fa10659639ab9357ba9ec22d27884d5712a6cbc7af7b68749e35cabb4d58) |

The vault is left **live and inspectable**: paused by the guardian proof, with a pending unpause proposal sitting on-chain. The two audit entries (seq 1 to 2, Blake2b-256 hash-chained, 16 ADA total outflow) verify end-to-end via `GET /api/vault/state`.

### Actor key hashes

`admin ae6b05c0...` · `agent ee47c6b6...` · `guardian e4281c21...` · `vendor 9c314145...`
(vendor address `addr_test1vzwrzs...qlt67fy`, the x402 payee)

## Quick Start

```bash
just build            # Aiken -> blueprint/plutus.json, MeshJS tsc, Vite UI
just test             # 538 on-chain checks + off-chain suite + 18 frontend Plutus V3/x402/aerospace tests
just deploy-preprod   # deploy + prove the vault live on Cardano Preprod
just frontend         # Command Center -> http://localhost:4173 (also serves /devX)
just clean
```

- **`just test`** runs `just test-on-chain` (38 unit + 5x100 fuzz = **538 checks**), `just test-off-chain` (21 unit/integration tests), and `just test-frontend` (18 real Plutus V3 red-team, custom sandbox, x402, and FAA/aerospace tests). `just test-integration` runs the full ephemeral Yaci DevKit E2E (12/12 scenarios).
- **`just deploy-preprod`** needs `MNEMONIC` plus one provider key (`DEMETER_API_KEY` preferred, or `BLOCKFROST_API_KEY` / `KOIOS_API_KEY`). See [`off-chain/.env.example`](off-chain/.env.example). Passing `--dry-run` validates env and connectivity without spending.
- **`just frontend`** reads `frontend/.env[.local]` and falls back to `../off-chain/.env.local`. See [`frontend/.env.example`](frontend/.env.example). Demeter is the default provider, and Blockfrost, Koios, or custom URLs can be switched inside the UI. `GET /api/vault/state` and `GET /api/aerospace/feed` serve pre-warmed live snapshots in single-digit milliseconds; `POST /api/redteam/custom` runs custom spend parameters against the compiled Plutus V3 validators; `GET /api/x402/intelligence` issues an HTTP 402 challenge and unlocks live FAA + orbital launch data on `?txHash=`.

## Layout

```
aegis-vault/
├── Justfile                 # build / test / deploy-preprod / frontend
├── on-chain/                # Aiken validators + 38 unit tests + 500 fuzz checks
├── off-chain/               # MeshJS SDK + deploy-preprod + integration suites
├── frontend/                # Vite/React Flight Deck UI + Node API (red-team, sandbox, x402, FAA/orbital feeds)
├── devnet/                  # Yaci DevKit local chain
├── deployment/preprod.json  # Live Preprod deployment record
├── blueprint/               # CIP-57 blueprint (build artifact)
├── spec/aegis-vault.md      # Protocol specification
└── pitch/AegisVault-Pitch.pdf
```

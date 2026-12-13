# AegisVault

**Give an AI agent a real Cardano budget. Plutus V3 enforces the limits on-chain.**

- **Live App:** https://hackathon.creativegrace.tech/devX
- **Pitch Deck:** [`pitch/AegisVault-Pitch.pdf`](pitch/AegisVault-Pitch.pdf) · **Spec:** [`spec/aegis-vault.md`](spec/aegis-vault.md)
- **Team:** Daniel Grace (Creative Grace, solo builder)

## What it does

AI agents need to pay for APIs, alerts, and bookings, but nobody wants to hand an AI a raw private key or credit card. AegisVault puts hard spending rules directly into Cardano Plutus V3 validators:

- **Net-outflow allowlist (`aegis_guard_spender`):** Only approved vendors can gain value. Self-returning change cannot hide a siphon, down to 1 lovelace.
- **Tiered escalation:** Small routine spends (under 10 ADA) run automatically. Larger spends require Guardian co-signature.
- **0-delay circuit breaker (`aegis_policy_settings`):** Guardian freezes the wallet in 1 block. Unpausing requires the Admin timelock.
- **Caps + audit chain (`aegis_audit_spender`):** 20 ADA/hour rolling cap, 50 ADA lifetime cap, 5 ADA fee cap, and a Blake2b-256 hash chain committing a 32-byte intent hash per spend.

### Who uses it (and why Cardano)

- **Daily travelers:** Fund a trip vault (or stream it with `linear_vesting`). Your AI travel copilot pays x402 live FAA delay alerts and lounges solo, taps you to co-sign hotel or flight rebooking, and freezes the wallet when you land.
- **Aviation, fleet, and corporate teams:** The same ContractsLibrary vaults protect crew budgets, drone delivery ops, satellite ground-station feeds, and DAO treasuries.
- **Why Cardano eUTxO:** Blocked agent spends fail off-chain for **$0** (no gas burned by looping AI agents), UTxO accounting stops ERC-20 `approve()` drain bugs, and `withdraw-0` + CIP-33 reference scripts run vesting and all 4 guardrails cheaply in one transaction.

## Architecture

```mermaid
flowchart LR
    AG[AI Agent] -->|spend| W[smart_wallet UTxO]
    W --> G[aegis_guard_spender]
    W --> A[aegis_audit_spender]
    W --> P[lovelace_spending_period_limit]
    W --> F[fee_cap]
    G -->|reads| S[aegis_policy_settings NFT]
    GU[Guardian] -->|EmergencyPause / co-sign| S
    V[linear_vesting] -->|atomic claim| W
    W -->|allowlisted net outflow| VENDOR[Approved Vendor]
```

### ContractsLibrary v0.2.0 (`contracts-library-aiken` + `@contracts-library/meshjs`)

| Component | Role |
|---|---|
| `smart_wallet` | Vault UTxO holding funds + wallet NFT |
| `settings` | NFT-locked `{current, next, next_apply}` state machine |
| `linear_vesting` | Timelocked vesting with claim + recovery |
| `lovelace_spending_period_limit` | 20 ADA / 1h rolling cap |
| `fee_cap` | 5 ADA max fee cap |

### Built new for AegisVault

| Component | Role |
|---|---|
| `aegis_policy_settings` | Typed policy + 0-delay Guardian `EmergencyPause` |
| `aegis_guard_spender` | Pause check, net-outflow allowlist, 10 ADA Guardian escalation |
| `aegis_audit_spender` | On-chain Blake2b-256 intent hash chain + 50 ADA lifetime cap |
| `claimVestingIntoVault` + CIP-33 refs | Atomic vesting-to-vault claim + 4 reference scripts |
| `aegis_properties.test.ak` | 5 fuzz suites x 100 runs (500 checks) + 38 unit tests |
| Command Center (`/devX`) | Live Preprod sync, Plutus V3 Sandbox, x402 gate, live FAA/METAR/orbital feed, CIP-30 wallet connect |

## Live Cardano Preprod Deployment

Deployed `2026-12-10` via [`off-chain/src/deploy-preprod.ts`](off-chain/src/deploy-preprod.ts) (record: [`deployment/preprod.json`](deployment/preprod.json), provider: Demeter).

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

### Proof transactions (all confirmed on Preprod)

| Step | Tx |
|---|---|
| Launch WalletConfig settings | [`e2f49948...`](https://preprod.cardanoscan.io/transaction/e2f49948e1b3accb6353ebc47a48f9c2e0fa7e96dde4682c81df3f91fe7e112a) |
| Launch aegis_policy_settings | [`b9dfd294...`](https://preprod.cardanoscan.io/transaction/b9dfd294ed9fa97eaced710f5e2b41d3143841676028d9a7790ed6527d278e8f) |
| Deploy 4 ref scripts (2 txs) | [`e76b7ced...`](https://preprod.cardanoscan.io/transaction/e76b7cedf391b5157e56ebc16e6b4c2214444adddad5039eadca378bf168c0cd) · [`6ba760ab...`](https://preprod.cardanoscan.io/transaction/6ba760abe3bfb28b165da5c0334b52ef9bb623326664009f659fb750d0730ec2) |
| Mint vault + register spenders | [`8a480e84...`](https://preprod.cardanoscan.io/transaction/8a480e8410750c0b267a43db750e9fd62d450e1b250f80123c88fe6196b03f62) |
| Lock 30 ADA vesting | [`0a6b5cb0...`](https://preprod.cardanoscan.io/transaction/0a6b5cb00c4ed8ff89fb2411c992f4e51804642bb66b1b3dda877401dd3b9dff) |
| Atomic vesting -> vault claim | [`0e2d2308...`](https://preprod.cardanoscan.io/transaction/0e2d2308a6c58567e6d0ed62c892449cf3970f8ccf2e48ad5c666b51d43bae94) |
| Autonomous 4 ADA agent spend | [`08fde324...`](https://preprod.cardanoscan.io/transaction/08fde3247343ef8c3a316c0415f2d7df9a3536668c8bc894cb19e5d60b9502f9) |
| Escalated 12 ADA guardian spend | [`b84e30c8...`](https://preprod.cardanoscan.io/transaction/b84e30c8372a8041655f4ecf4353de21fa962ff3d8e589da859fc8e7018c8e15) |
| 0-delay EmergencyPause | [`92afc011...`](https://preprod.cardanoscan.io/transaction/92afc01105629afff766eb05dd71de595ca5e148e9950b05320348f1c946ebc6) |
| Timelocked propose-unpause | [`9215fa10...`](https://preprod.cardanoscan.io/transaction/9215fa10659639ab9357ba9ec22d27884d5712a6cbc7af7b68749e35cabb4d58) |

Actors: `admin ae6b05c0...` · `agent ee47c6b6...` · `guardian e4281c21...` · `vendor 9c314145...` (`addr_test1vzwrzs...qlt67fy`, x402 payee).

## Quick Start

```bash
just build            # Aiken -> blueprint/plutus.json, MeshJS tsc, Vite UI
just test             # 538 on-chain + off-chain + 18 frontend + Yaci DevKit E2E
just frontend         # Preprod Command Center -> http://localhost:4173
just deploy-preprod   # Deploy + run live Preprod proof txs
just clean
```

- **Frontend config:** [`frontend/.env.example`](frontend/.env.example) (accepts Demeter, Blockfrost, or Koios key; also switchable in the UI).
- **Deployer config:** [`off-chain/.env.example`](off-chain/.env.example) (`MNEMONIC` + provider key; `--dry-run` checks config without spending).

## Layout

```
aegis-vault/
├── Justfile                 # build / test / frontend / deploy-preprod
├── on-chain/                # Aiken validators + 38 unit tests + 500 fuzz checks
├── off-chain/               # MeshJS SDK + deploy-preprod + Yaci E2E
├── frontend/                # React UI + Node API (Plutus V3 sandbox, x402, FAA/METAR feed)
├── devnet/                  # Ephemeral Yaci DevKit runner
├── deployment/preprod.json  # Live Preprod record
├── blueprint/               # CIP-57 blueprint (generated)
├── spec/aegis-vault.md      # Protocol spec
└── pitch/AegisVault-Pitch.pdf
```

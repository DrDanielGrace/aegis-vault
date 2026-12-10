//// AegisVault value accounting: how much lovelace actually left the wallet,
//// and the proof that no credential outside the allowlist gained anything.

use aiken/collection/list
use cardano/address.{Credential}
use cardano/assets.{AssetName, Lovelace}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use cardano/assets

/// Net lovelace outflow of the wallet: summed input minus output lovelace
/// across the NFT-bearing UTxOs at `wallet`. NFT-less outputs at the wallet
/// address are not wallet funds and are ignored.
pub fn wallet_net_lovelace_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Lovelace {
  let input =
    sum_at_credential(
      list.map(self.inputs, fn(input) { input.output }),
      wallet,
      wallet_token_name,
    )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.lovelace_of(input) - assets.lovelace_of(output)
}

/// Every credential in `self.outputs` that is neither the wallet nor an
/// allowed payee must not net-gain: for each such `cred`, the total of every
/// asset (lovelace and each native token) across outputs to `cred` must not
/// exceed the total across inputs spending from `cred`.
///
/// This cleanly permits fee-payer change outputs (their credential funds them,
/// so out ≤ in) while mathematically preventing even 1 lovelace or 1 native
/// token from being siphoned to an unapproved credential.
pub fn non_allowlisted_no_net_gain(
  self: Transaction,
  wallet: Credential,
  allowed_payees: List<Credential>,
) -> Bool {
  let foreign =
    self.outputs
      |> list.map(fn(o) { o.address.payment_credential })
      |> list.filter(
          fn(c) { c != wallet && !list.has(allowed_payees, c) },
        )
      |> list.unique()

  list.all(
    foreign,
    fn(cred) {
      let in_value =
        list.foldl(
          self.inputs,
          assets.zero,
          fn(i, acc) {
            if i.output.address.payment_credential == cred {
              assets.merge(acc, i.output.value)
            } else {
              acc
            }
          },
        )
      let out_value =
        list.foldl(
          self.outputs,
          assets.zero,
          fn(o, acc) {
            if o.address.payment_credential == cred {
              assets.merge(acc, o.value)
            } else {
              acc
            }
          },
        )
      // flatten covers lovelace too (policy "", asset ""): out ≤ in per asset.
      list.all(
        assets.flatten(out_value),
        fn(t) { assets.quantity_of(in_value, t.1st, t.2nd) >= t.3rd },
      )
    },
  )
}

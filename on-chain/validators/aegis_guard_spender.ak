//// AegisVault guardrail spender (delegated withdraw-0 script).
////
//// Runs on every `Spend` of the wallet and enforces the live `AegisPolicy`
//// read from the `aegis_policy_settings` reference input:
////   1. circuit breaker — rejected while `paused`;
////   2. confirmation-of-payee — no credential outside `allowed_payees` may
////      net-gain any asset (lovelace or native token);
////   3. tiered escalation — a net outflow at or above `escalation_threshold`
////      requires the guardian's authorization.
////
//// Stateless: its `Data` entry in the wallet datum stays the canonical `0`.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/authorization.{is_authorized}
use contracts_library/settings/utils.{get_settings_datum}
use contracts_library/smart_wallet/withdrawal
use aegis/accounting
use aegis/types.{AegisPolicy}

validator aegis_guard_spender(
  wallet: Credential,
  wallet_token_name: AssetName,
  policy_settings_policy: PolicyId,
  policy_settings_token_name: AssetName,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      withdrawal.stateless_data_valid,
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    withdrawal.reference_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      withdrawal.Spender,
      fn(tx) {
        let settings_datum =
          get_settings_datum(
            tx,
            policy_settings_policy,
            policy_settings_token_name,
          )
        expect policy: AegisPolicy = settings_datum.current
        let outflow =
          accounting.wallet_net_lovelace_outflow(
            tx,
            wallet,
            wallet_token_name,
          )
        and {
          !policy.paused,
          accounting.non_allowlisted_no_net_gain(
            tx,
            wallet,
            policy.allowed_payees,
          ),
          outflow < policy.escalation_threshold || is_authorized(
            policy.guardian,
            tx.extra_signatories,
            tx.withdrawals,
          ),
        }
      },
    )
  }

  else(_) {
    fail
  }
}

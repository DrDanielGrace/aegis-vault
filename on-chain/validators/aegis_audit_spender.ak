//// AegisVault audit spender (delegated withdraw-0 script).
////
//// Runs on every `Spend` of the wallet and advances an append-only,
//// hash-chained audit trail stored as its `Data` in the wallet datum's
//// `spenders` map: each spend must carry a 32-byte intent hash, bump `seq` by
//// exactly one, accumulate the real net lovelace outflow into `total_spent`
//// (bounded by `lifetime_cap`), and extend the tip chain as
//// `tip = blake2b_256(prev_tip ‖ intent_hash ‖ outflow_u64be)`.
////
//// The chain makes the ledger itself the audit log: intents cannot be
//// reordered, dropped, or forged without breaking the tip hash.

use aiken/primitive/bytearray
use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, Lovelace}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use aegis/accounting
use aegis/types.{
  AuditState, compute_audit_tip, initial_audit_state_valid,
}

validator aegis_audit_spender(
  wallet: Credential,
  wallet_token_name: AssetName,
  lifetime_cap: Lovelace,
) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(data) { lifetime_cap > 0 && initial_audit_state_valid(data) },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    expect old_state: AuditState =
      withdrawal.own_withdrawal_data_in(
        self,
        wallet,
        wallet_token_name,
        own_hash,
      )
    expect new_state: AuditState =
      withdrawal.own_withdrawal_data(self, wallet, wallet_token_name, own_hash)
    let outflow =
      accounting.wallet_net_lovelace_outflow(self, wallet, wallet_token_name)
    and {
      outflow > 0,
      bytearray.length(new_state.last_intent_hash) == 32,
      new_state.seq == old_state.seq + 1,
      new_state.total_spent == old_state.total_spent + outflow,
      new_state.total_spent <= lifetime_cap,
      new_state.tip_hash == compute_audit_tip(
        old_state.tip_hash,
        new_state.last_intent_hash,
        outflow,
      ),
    }
  }

  else(_) {
    fail
  }
}

use anchor_lang::prelude::*;

#[constant]
pub const POLICY_SEED: &[u8] = b"vault-policy";

#[constant]
pub const VAULT_SEED: &[u8] = b"vault";

/// Maximum byte length accepted for the off-chain workflow identity.
pub const MAX_WORKFLOW_ID_LEN: usize = 64;

/// Raydium's Route V2 router on mainnet. The Trade API builds swaps against
/// this program, which performs the pool routing internally.
pub const RAYDIUM_ROUTER_MAINNET: Pubkey =
    pubkey!("routeUGWgWzqBWFcrCfv8tritsqukccJPu3q5GPP3xS");

/// Raydium's Route V2 router on devnet.
pub const RAYDIUM_ROUTER_DEVNET: Pubkey =
    pubkey!("DRaybByLpbUL57LJARs3j8BitTxVfzBg351EaMr5UTCd");

/// Lamports transferred from the vault PDA to the executor on each automated
/// run as a network-fee reimbursement. The vault (funded by the user) pays its
/// own execution cost so the operator does not subsidize transactions.
pub const EXECUTION_FEE_LAMPORTS: u64 = 10_000;

/// Returns true when `program` is a known Raydium router we allow the vault to
/// CPI into. Keeping this an allowlist stops a compromised keeper from turning
/// `execute_swap` into an arbitrary "drain via any program" primitive.
pub fn is_allowed_swap_program(program: &Pubkey) -> bool {
    *program == RAYDIUM_ROUTER_MAINNET || *program == RAYDIUM_ROUTER_DEVNET
}

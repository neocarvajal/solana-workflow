pub mod constants;
pub mod error;
pub mod hash;
pub mod instructions;
pub mod state;

use anchor_lang::prelude::*;

pub use constants::*;
pub use hash::*;
pub use instructions::*;
pub use state::*;

declare_id!("dB4W6X19PphXLpSPZfe6ZjQkpBHpfHFDDeUddEGdqQA");

#[program]
pub mod solana_flows_vault {
    use super::*;

    pub fn initialize_policy(
        ctx: Context<InitializePolicy>,
        workflow_id: String,
        workflow_hash: [u8; 32],
        destination: Pubkey,
        asset_mint: Pubkey,
        max_per_run: u64,
        max_total: u64,
        min_interval_seconds: i64,
        expires_at: i64,
        keeper: Option<Pubkey>,
    ) -> Result<()> {
        crate::instructions::initialize_policy::handle_initialize_policy(
            ctx,
            workflow_id,
            workflow_hash,
            destination,
            asset_mint,
            max_per_run,
            max_total,
            min_interval_seconds,
            expires_at,
            keeper,
        )
    }

    pub fn update_policy(
        ctx: Context<UpdatePolicy>,
        destination: Pubkey,
        max_per_run: u64,
        max_total: u64,
        min_interval_seconds: i64,
        expires_at: i64,
        keeper: Option<Pubkey>,
        asset_mint: Pubkey,
    ) -> Result<()> {
        crate::instructions::update_policy::handle_update_policy(
            ctx,
            destination,
            max_per_run,
            max_total,
            min_interval_seconds,
            expires_at,
            keeper,
            asset_mint,
        )
    }

    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        crate::instructions::set_paused::handle_set_paused(ctx, paused)
    }

    pub fn deposit_sol(ctx: Context<DepositSol>, amount: u64) -> Result<()> {
        crate::instructions::deposit_sol::handle_deposit_sol(ctx, amount)
    }

    pub fn withdraw_sol(ctx: Context<WithdrawSol>, amount: u64) -> Result<()> {
        crate::instructions::withdraw_sol::handle_withdraw_sol(ctx, amount)
    }

    pub fn execute_transfer_sol(
        ctx: Context<ExecuteTransferSol>,
        amount: u64,
    ) -> Result<()> {
        crate::instructions::execute_transfer_sol::handle_execute_transfer_sol(ctx, amount)
    }

    pub fn deposit_spl(ctx: Context<DepositSpl>, amount: u64) -> Result<()> {
        crate::instructions::deposit_spl::handle_deposit_spl(ctx, amount)
    }

    pub fn withdraw_spl(ctx: Context<WithdrawSpl>, amount: u64) -> Result<()> {
        crate::instructions::withdraw_spl::handle_withdraw_spl(ctx, amount)
    }

    pub fn execute_transfer_spl(
        ctx: Context<ExecuteTransferSpl>,
        amount: u64,
    ) -> Result<()> {
        crate::instructions::execute_transfer_spl::handle_execute_transfer_spl(ctx, amount)
    }

    /// Moves an SPL asset held by the vault through an allowlisted Raydium
    /// router and forwards the resulting asset to the policy destination.
    ///
    /// The route itself is built off-chain by the Raydium Trade API and passed
    /// as forward-only CPI instructions. The program enforces the same policy
    /// caps as `execute_transfer_*`, snapshots the vault balance before/after,
    /// and only lets the vault PDA sign — so the writer of the route can never
    /// redirect the vault or drain more than `amount_in`.
    pub fn execute_swap(
        ctx: Context<ExecuteSwap>,
        amount_in: u64,
        min_amount_out: u64,
        input_is_native: bool,
        output_is_native: bool,
        cpis: Vec<SwapCpi>,
    ) -> Result<()> {
        crate::instructions::execute_swap::handle_execute_swap(
            ctx,
            amount_in,
            min_amount_out,
            input_is_native,
            output_is_native,
            cpis,
        )
    }
}

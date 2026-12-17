use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    instruction::{AccountMeta, Instruction},
    program::invoke_signed,
};
use anchor_lang::system_program;
use anchor_lang::AccountDeserialize;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

use crate::{
    constants::*,
    error::VaultError,
    state::{SwapExecuted, VaultPolicy},
};

/// One instruction that the vault forwards to the swap program.
///
/// The account list is expressed as indexes into the outer instruction's
/// `remaining_accounts` so the payload stays compact and the vault can rebuild
/// the exact metas (with itself marked as the only signer).
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct SwapCpi {
    pub account_indexes: Vec<u8>,
    pub data: Vec<u8>,
}

#[derive(Accounts)]
pub struct ExecuteSwap<'info> {
    #[account(
        mut,
        seeds = [POLICY_SEED, policy.owner.as_ref(), policy.workflow_hash.as_ref()],
        bump = policy.bump
    )]
    pub policy: Account<'info, VaultPolicy>,
    /// CHECK: Derived PDA. The only account that can sign the swap CPIs.
    #[account(
        mut,
        seeds = [VAULT_SEED, policy.owner.as_ref(), policy.workflow_hash.as_ref()],
        bump = policy.vault_bump
    )]
    pub vault: UncheckedAccount<'info>,
    /// CHECK: Must match policy.destination; checked in the handler.
    #[account(mut)]
    pub destination: UncheckedAccount<'info>,
    /// CHECK: Vault-owned token account holding the input asset (SPL input).
    #[account(mut)]
    pub vault_input_ata: UncheckedAccount<'info>,
    /// CHECK: Vault-owned token account that receives the output (SPL output).
    #[account(mut)]
    pub vault_output_ata: UncheckedAccount<'info>,
    /// CHECK: Destination-owned token account that receives the output (SPL output).
    #[account(mut)]
    pub destination_output_ata: UncheckedAccount<'info>,
    /// CHECK: Mint of the swap output asset (SPL output).
    pub output_mint: UncheckedAccount<'info>,
    /// CHECK: Allowlisted Raydium router program; validated in the handler.
    pub swap_program: UncheckedAccount<'info>,
    #[account(mut)]
    pub crank: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

fn token_account(account: &UncheckedAccount) -> Result<TokenAccount> {
    let info = account.to_account_info();
    require_keys_eq!(*info.owner, token::ID, VaultError::InvalidVaultTokenAccount);
    let data = info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    TokenAccount::try_deserialize(&mut slice)
}

fn mint_account(account: &UncheckedAccount) -> Result<Mint> {
    let info = account.to_account_info();
    require_keys_eq!(*info.owner, token::ID, VaultError::InvalidOutputTokenAccount);
    let data = info.try_borrow_data()?;
    let mut slice: &[u8] = &data;
    Mint::try_deserialize(&mut slice)
}

pub fn handle_execute_swap(
    ctx: Context<ExecuteSwap>,
    amount_in: u64,
    min_amount_out: u64,
    input_is_native: bool,
    output_is_native: bool,
    cpis: Vec<SwapCpi>,
) -> Result<()> {
    let policy = &mut ctx.accounts.policy;

    require!(amount_in > 0, VaultError::AmountZero);
    require!(!policy.paused, VaultError::PolicyPaused);
    require!(!cpis.is_empty(), VaultError::InvalidSwapRoute);
    require!(
        !(input_is_native && output_is_native),
        VaultError::NativeSwapNotSupported
    );
    require_keys_eq!(
        ctx.accounts.destination.key(),
        policy.destination,
        VaultError::InvalidDestination
    );

    let swap_program_key = ctx.accounts.swap_program.key();
    require!(
        is_allowed_swap_program(&swap_program_key),
        VaultError::InvalidSwapProgram
    );
    require!(
        ctx.accounts.swap_program.to_account_info().executable,
        VaultError::InvalidSwapProgram
    );

    if let Some(keeper) = policy.keeper {
        require_keys_eq!(ctx.accounts.crank.key(), keeper, VaultError::KeeperOnly);
    }

    let now = Clock::get()?.unix_timestamp;
    require!(
        policy.expires_at == 0 || now < policy.expires_at,
        VaultError::PolicyExpired
    );
    if policy.last_execution_at != 0 {
        let next_allowed = policy
            .last_execution_at
            .checked_add(policy.min_interval_seconds)
            .ok_or(VaultError::MathOverflow)?;
        require!(now >= next_allowed, VaultError::IntervalNotElapsed);
    }
    require!(
        amount_in <= policy.max_per_run,
        VaultError::AmountExceedsPerRun
    );
    let new_total = policy
        .total_spent
        .checked_add(amount_in)
        .ok_or(VaultError::MathOverflow)?;
    require!(
        new_total <= policy.max_total,
        VaultError::AmountExceedsTotal
    );

    let vault_key = ctx.accounts.vault.key();
    let rent = Rent::get()?;

    // Snapshot the input before the CPI so a buggy or malicious route cannot
    // spend more than the policy authorized.
    let input_before = if input_is_native {
        require!(
            policy.asset_mint == Pubkey::default(),
            VaultError::UnsupportedAssetMint
        );
        let lamports = ctx.accounts.vault.lamports();
        require!(
            lamports >= amount_in.saturating_add(rent.minimum_balance(0)),
            VaultError::InsufficientVaultBalance
        );
        lamports
    } else {
        let input = token_account(&ctx.accounts.vault_input_ata)?;
        require_keys_eq!(
            input.mint,
            policy.asset_mint,
            VaultError::UnsupportedAssetMint
        );
        require_keys_eq!(
            input.owner,
            vault_key,
            VaultError::InvalidVaultTokenAccount
        );
        require!(
            input.amount >= amount_in,
            VaultError::InsufficientVaultBalance
        );
        input.amount
    };

    let (output_before, output_decimals) = if output_is_native {
        (ctx.accounts.vault.lamports(), 0u8)
    } else {
        let output_mint_key = ctx.accounts.output_mint.key();
        let output_mint = mint_account(&ctx.accounts.output_mint)?;
        let vault_output = token_account(&ctx.accounts.vault_output_ata)?;
        require_keys_eq!(
            vault_output.mint,
            output_mint_key,
            VaultError::UnsupportedAssetMint
        );
        require_keys_eq!(
            vault_output.owner,
            vault_key,
            VaultError::InvalidVaultTokenAccount
        );
        let destination_output = token_account(&ctx.accounts.destination_output_ata)?;
        require_keys_eq!(
            destination_output.mint,
            output_mint_key,
            VaultError::UnsupportedAssetMint
        );
        require_keys_eq!(
            destination_output.owner,
            policy.destination,
            VaultError::InvalidOutputTokenAccount
        );
        (vault_output.amount, output_mint.decimals)
    };

    let vault_seeds: &[&[u8]] = &[
        VAULT_SEED,
        policy.owner.as_ref(),
        policy.workflow_hash.as_ref(),
        &[policy.vault_bump],
    ];
    let remaining = ctx.remaining_accounts;

    for cpi in cpis.iter() {
        let mut metas = Vec::with_capacity(cpi.account_indexes.len());
        let mut infos = Vec::with_capacity(cpi.account_indexes.len());
        for index in cpi.account_indexes.iter() {
            let info = remaining
                .get(*index as usize)
                .ok_or(VaultError::InvalidSwapRoute)?;
            metas.push(AccountMeta {
                pubkey: info.key(),
                // The vault is the only signer we grant. Everything else the
                // route references must already be a writable/read-only account
                // in the outer transaction.
                is_signer: info.key() == vault_key,
                is_writable: info.is_writable,
            });
            infos.push(info.clone());
        }
        let instruction = Instruction {
            program_id: swap_program_key,
            accounts: metas,
            data: cpi.data.clone(),
        };
        invoke_signed(&instruction, &infos, &[vault_seeds])?;
    }

    let input_after = if input_is_native {
        ctx.accounts.vault.lamports()
    } else {
        token_account(&ctx.accounts.vault_input_ata)?.amount
    };
    // The router wraps native SOL in a temporary WSOL account and closes it
    // during cleanup, which can return that account's rent to the vault. So the
    // policy cap is an upper bound: never spend more than `amount_in`, but allow
    // the cleanup refund to make the measured spend slightly smaller.
    let spent = input_before
        .checked_sub(input_after)
        .ok_or(VaultError::SwapAmountMismatch)?;
    require!(
        spent > 0 && spent <= amount_in,
        VaultError::SwapAmountMismatch
    );

    let (received, output_mint_key) = if output_is_native {
        let after = ctx.accounts.vault.lamports();
        let received = after
            .checked_sub(output_before)
            .ok_or(VaultError::SwapAmountMismatch)?;
        require!(received >= min_amount_out, VaultError::SlippageExceeded);
        if received > 0 {
            system_program::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.system_program.key(),
                    system_program::Transfer {
                        from: ctx.accounts.vault.to_account_info(),
                        to: ctx.accounts.destination.to_account_info(),
                    },
                    &[vault_seeds],
                ),
                received,
            )?;
        }
        (received, Pubkey::default())
    } else {
        let output_after = token_account(&ctx.accounts.vault_output_ata)?.amount;
        let received = output_after
            .checked_sub(output_before)
            .ok_or(VaultError::SwapAmountMismatch)?;
        require!(received >= min_amount_out, VaultError::SlippageExceeded);
        if received > 0 {
            token::transfer_checked(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.key(),
                    TransferChecked {
                        from: ctx.accounts.vault_output_ata.to_account_info(),
                        mint: ctx.accounts.output_mint.to_account_info(),
                        to: ctx.accounts.destination_output_ata.to_account_info(),
                        authority: ctx.accounts.vault.to_account_info(),
                    },
                    &[vault_seeds],
                ),
                received,
                output_decimals,
            )?;
        }
        (received, ctx.accounts.output_mint.key())
    };

    // Best-effort execution fee from vault SOL buffer (user-funded) to executor.
    let rent_after = Rent::get()?;
    let min_balance = rent_after.minimum_balance(0);
    let available_fee = ctx
        .accounts
        .vault
        .lamports()
        .saturating_sub(min_balance);
    let fee = available_fee.min(EXECUTION_FEE_LAMPORTS);
    if fee > 0 {
        system_program::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.system_program.key(),
                system_program::Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.crank.to_account_info(),
                },
                &[vault_seeds],
            ),
            fee,
        )?;
    }

    policy.total_spent = new_total;
    policy.last_execution_at = now;

    emit!(SwapExecuted {
        owner: policy.owner,
        workflow_id: policy.workflow_id.clone(),
        destination: policy.destination,
        input_mint: policy.asset_mint,
        output_mint: output_mint_key,
        amount_in,
        amount_out: received,
        total_spent: policy.total_spent,
        executed_at: now,
    });

    Ok(())
}

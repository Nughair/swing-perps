//! Swing — perpetual futures on prediction-market odds.
//!
//! Trade the *swing* in a market's probability (e.g. 37% -> 55%) with leverage and
//! no expiry pressure, against an LP pool. The risk engine is resolution-aware:
//! margin is charged on the position's worst-case loss (price -> 0 or 1), and the
//! leverage cap decays to 1x (fully collateralised) as the known resolution time
//! approaches, then the market goes reduce-only. A circuit breaker halts opens when
//! the oracle odds jump, which is how real-world news shows up in prediction markets.

pub mod math;

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, MintTo, Token, TokenAccount, Transfer};
use math::*;

declare_id!("EqENPkUxF9Fw3fTCiuL9bVT6Nk6x5ESHviEBAWezgCYr");

pub const CONFIG_SEED: &[u8] = b"config";
pub const MARKET_SEED: &[u8] = b"market";
pub const VAULT_SEED: &[u8] = b"vault";
pub const POSITION_SEED: &[u8] = b"position";
pub const LP_SEED: &[u8] = b"lp";
pub const FAUCET_SEED: &[u8] = b"faucet";

pub const MAX_QUESTION: usize = 120;
pub const MAX_SOURCE: usize = 96;
pub const FAUCET_MAX: u64 = 10_000 * 1_000_000;

pub const STATUS_ACTIVE: u8 = 0;
pub const STATUS_SETTLED: u8 = 1;

#[program]
pub mod swing {
    use super::*;

    /// One-time global config. `test_usdc` mint authority must be the faucet PDA (devnet demo).
    pub fn init_config(ctx: Context<InitConfig>, keeper: Pubkey, faucet_enabled: bool) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.keeper = keeper;
        c.usdc_mint = ctx.accounts.usdc_mint.key();
        c.faucet_enabled = faucet_enabled;
        c.market_count = 0;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn set_keeper(ctx: Context<AdminOnly>, keeper: Pubkey) -> Result<()> {
        ctx.accounts.config.keeper = keeper;
        Ok(())
    }

    /// Devnet-only test USDC faucet so anyone can try the app.
    pub fn faucet(ctx: Context<Faucet>, amount: u64) -> Result<()> {
        require!(ctx.accounts.config.faucet_enabled, SwingError::FaucetDisabled);
        require!(amount > 0 && amount <= FAUCET_MAX, SwingError::BadAmount);
        let bump = ctx.bumps.faucet_authority;
        let seeds: &[&[u8]] = &[FAUCET_SEED, &[bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.key(),
                MintTo {
                    mint: ctx.accounts.usdc_mint.to_account_info(),
                    to: ctx.accounts.user_usdc.to_account_info(),
                    authority: ctx.accounts.faucet_authority.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    }

    pub fn create_market(ctx: Context<CreateMarket>, args: CreateMarketArgs) -> Result<()> {
        require!(args.question.len() <= MAX_QUESTION, SwingError::StringTooLong);
        require!(args.source.len() <= MAX_SOURCE, SwingError::StringTooLong);
        require!(args.initial_price > 0 && args.initial_price < PPM, SwingError::BadPrice);
        require!(args.max_leverage_bps >= BPS && args.max_leverage_bps <= 200_000, SwingError::BadParam);
        require!(args.mm_bps > 0 && args.mm_bps < BPS, SwingError::BadParam);
        // maintenance must sit strictly below initial margin at max leverage
        require!((args.mm_bps as u128) * (args.max_leverage_bps as u128) < (BPS as u128) * (BPS as u128), SwingError::BadParam);
        require!(args.fee_bps <= 500 && args.liq_fee_bps <= 1_000, SwingError::BadParam);
        let now = Clock::get()?.unix_timestamp;
        require!(args.resolve_ts > now, SwingError::BadParam);

        let config = &mut ctx.accounts.config;
        let m = &mut ctx.accounts.market;
        m.id = config.market_count;
        config.market_count += 1;
        m.config = config.key();
        m.vault = ctx.accounts.vault.key();
        m.question = args.question;
        m.source = args.source;
        m.resolve_ts = args.resolve_ts;
        m.taper_secs = args.taper_secs;
        m.lock_secs = args.lock_secs;
        m.max_leverage_bps = args.max_leverage_bps;
        m.mm_bps = args.mm_bps;
        m.fee_bps = args.fee_bps;
        m.liq_fee_bps = args.liq_fee_bps;
        m.funding_k = args.funding_k;
        m.max_staleness = args.max_staleness;
        m.jump_bps = args.jump_bps;
        m.halt_secs = args.halt_secs;
        m.skew_cap_bps = args.skew_cap_bps;
        m.price = args.initial_price;
        m.price_ts = now;
        m.last_funding_ts = now;
        m.status = STATUS_ACTIVE;
        m.bump = ctx.bumps.market;
        m.vault_bump = ctx.bumps.vault;
        emit!(MarketCreated { market: m.key(), id: m.id, resolve_ts: m.resolve_ts });
        Ok(())
    }

    /// Keeper pushes the reference odds (e.g. Polymarket CLOB midpoint).
    /// A move larger than `jump_bps` trips the circuit breaker: no new risk for `halt_secs`.
    pub fn push_price(ctx: Context<KeeperMarket>, price: u64) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_ACTIVE, SwingError::MarketSettled);
        require!(price > 0 && price < PPM, SwingError::BadPrice);
        let now = Clock::get()?.unix_timestamp;
        accrue_funding(m, now);
        let moved = (price as i64 - m.price as i64).unsigned_abs();
        if m.jump_bps > 0 && moved * BPS / PPM >= m.jump_bps {
            m.halted_until = now + m.halt_secs;
            emit!(CircuitBreaker { market: m.key(), from: m.price, to: price, halted_until: m.halted_until });
        }
        m.price = price;
        m.price_ts = now;
        Ok(())
    }

    /// Resolve: final price is 0 (NO) or 1_000_000 (YES). Can happen early (event occurred).
    pub fn resolve_market(ctx: Context<KeeperMarket>, final_price: u64) -> Result<()> {
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_ACTIVE, SwingError::MarketSettled);
        require!(final_price == 0 || final_price == PPM, SwingError::BadPrice);
        let now = Clock::get()?.unix_timestamp;
        accrue_funding(m, now);
        m.status = STATUS_SETTLED;
        m.price = final_price;
        m.price_ts = now;
        emit!(MarketResolved { market: m.key(), final_price });
        Ok(())
    }

    pub fn lp_deposit(ctx: Context<LpAction>, amount: u64) -> Result<()> {
        require!(amount > 0, SwingError::BadAmount);
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_ACTIVE, SwingError::MarketSettled);
        accrue_funding(m, now);
        let value = pool_value(m);
        let shares = if m.lp_shares == 0 || value <= 0 {
            amount
        } else {
            ((amount as u128) * (m.lp_shares as u128) / (value as u128)) as u64
        };
        require!(shares > 0, SwingError::BadAmount);
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;
        m.pool_balance += amount as i64;
        m.lp_shares += shares;
        let lp = &mut ctx.accounts.lp;
        lp.owner = ctx.accounts.owner.key();
        lp.market = m.key();
        lp.shares += shares;
        lp.bump = ctx.bumps.lp;
        emit!(LpEvent { market: m.key(), owner: lp.owner, amount, shares, deposit: true });
        Ok(())
    }

    pub fn lp_withdraw(ctx: Context<LpAction>, shares: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let lp = &mut ctx.accounts.lp;
        require!(shares > 0 && shares <= lp.shares, SwingError::BadAmount);
        accrue_funding(m, now);
        if m.status == STATUS_ACTIVE {
            require!(now - m.price_ts <= m.max_staleness, SwingError::StalePrice);
        }
        let value = pool_value(m).max(0) as u128;
        let mut amount = (value * shares as u128 / m.lp_shares as u128) as u64;
        // Never pay out collateral that belongs to open positions.
        amount = amount.min(m.pool_balance.max(0) as u64);
        if m.status == STATUS_ACTIVE {
            // keep enough liquidity to cover the worst-case net trader payout cap
            let remaining_value = value.saturating_sub(amount as u128);
            let skew = net_skew_notional(m) as u128;
            require!(skew * BPS as u128 <= remaining_value * m.skew_cap_bps as u128 || m.lp_shares == shares, SwingError::PoolUtilisation);
        }
        m.lp_shares -= shares;
        m.pool_balance -= amount as i64;
        lp.shares -= shares;
        pay_from_vault(m, &ctx.accounts.vault, &ctx.accounts.user_usdc, &ctx.accounts.token_program, amount)?;
        emit!(LpEvent { market: m.key(), owner: lp.owner, amount, shares, deposit: false });
        Ok(())
    }

    /// Open or increase a position. `side`: 0 = long YES odds, 1 = short YES odds.
    pub fn open_position(ctx: Context<OpenPosition>, side: u8, size: u64, collateral: u64) -> Result<()> {
        require!(side <= SIDE_SHORT, SwingError::BadParam);
        require!(size > 0, SwingError::BadAmount);
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        require!(m.status == STATUS_ACTIVE, SwingError::MarketSettled);
        require!(now - m.price_ts <= m.max_staleness, SwingError::StalePrice);
        require!(now >= m.halted_until, SwingError::CircuitBreaker);
        accrue_funding(m, now);
        let lev = leverage_cap_bps(now, m.resolve_ts, m.taper_secs, m.lock_secs, m.max_leverage_bps);
        require!(lev > 0, SwingError::ReduceOnly);

        let p = &mut ctx.accounts.position;
        if p.size > 0 {
            require!(p.side == side, SwingError::SideMismatch);
            // settle accrued funding into collateral before merging
            let owed = funding_owed(p.size, index_for(m, side), p.funding_snapshot) as u64;
            let paid = owed.min(p.collateral);
            p.collateral -= paid;
            m.total_collateral -= paid;
            m.pool_balance += paid as i64;
        } else {
            p.owner = ctx.accounts.owner.key();
            p.market = m.key();
            p.side = side;
            p.bump = ctx.bumps.position;
            p.opened_ts = now;
        }
        let fee = (notional(size, m.price) as u128 * m.fee_bps as u128 / BPS as u128) as u64;
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            collateral.checked_add(fee).ok_or(SwingError::Overflow)?,
        )?;
        m.pool_balance += fee as i64;
        m.fees_collected += fee;

        let new_size = p.size.checked_add(size).ok_or(SwingError::Overflow)?;
        let new_entry = avg_entry(p.size, p.entry_price, size, m.price);
        let new_coll = p.collateral + collateral;
        // equity of merged position at current price must cover initial margin
        let eq = equity(new_coll, pnl(side, new_size, new_entry, m.price), 0);
        let im = initial_margin(side, new_size, m.price, lev).ok_or(SwingError::ReduceOnly)?;
        require!(eq >= im as i128, SwingError::InsufficientMargin);

        // aggregate book-keeping
        if side == SIDE_LONG {
            m.oi_long += size;
            m.long_cost += (size as u128) * (m.price as u128) / PPM as u128;
        } else {
            m.oi_short += size;
            m.short_cost += (size as u128) * (m.price as u128) / PPM as u128;
        }
        m.total_collateral += collateral;
        // LP protection: worst-case net skew must stay within pool capacity
        let skew = net_skew_notional(m) as u128;
        let pv = pool_value(m).max(0) as u128;
        require!(skew * BPS as u128 <= pv * m.skew_cap_bps as u128, SwingError::PoolUtilisation);

        p.size = new_size;
        p.entry_price = new_entry;
        p.collateral = new_coll;
        p.funding_snapshot = index_for(m, side);
        m.volume += notional(size, m.price);
        m.trades += 1;
        emit!(TradeEvent { market: m.key(), owner: p.owner, side, size, price: m.price, collateral, fee, kind: 0, pnl: 0 });
        Ok(())
    }

    pub fn add_collateral(ctx: Context<ModifyPosition>, amount: u64) -> Result<()> {
        require!(amount > 0, SwingError::BadAmount);
        let m = &mut ctx.accounts.market;
        let p = &mut ctx.accounts.position;
        require!(p.size > 0, SwingError::NoPosition);
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                Transfer {
                    from: ctx.accounts.user_usdc.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )?;
        p.collateral += amount;
        m.total_collateral += amount;
        Ok(())
    }

    /// Reduce or close (size = position size) at the oracle price. Allowed in reduce-only windows.
    pub fn close_position(ctx: Context<ModifyPosition>, size: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let p = &mut ctx.accounts.position;
        require!(p.size > 0 && size > 0 && size <= p.size, SwingError::BadAmount);
        if m.status == STATUS_ACTIVE {
            require!(now - m.price_ts <= m.max_staleness, SwingError::StalePrice);
        }
        accrue_funding(m, now);
        let fee = if m.status == STATUS_ACTIVE {
            (notional(size, m.price) as u128 * m.fee_bps as u128 / BPS as u128) as u64
        } else {
            0
        };
        let payout = reduce(m, p, size, fee, 1)?;
        pay_from_vault(m, &ctx.accounts.vault, &ctx.accounts.user_usdc, &ctx.accounts.token_program, payout)?;
        Ok(())
    }

    /// Permissionless liquidation. Liquidator earns `liq_fee_bps` of notional (capped by equity).
    pub fn liquidate(ctx: Context<Liquidate>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let m = &mut ctx.accounts.market;
        let p = &mut ctx.accounts.position;
        require!(m.status == STATUS_ACTIVE, SwingError::MarketSettled);
        require!(p.size > 0, SwingError::NoPosition);
        require!(now - m.price_ts <= m.max_staleness, SwingError::StalePrice);
        accrue_funding(m, now);
        let owed = funding_owed(p.size, index_for(m, p.side), p.funding_snapshot);
        let eq = equity(p.collateral, pnl(p.side, p.size, p.entry_price, m.price), owed);
        let mm = maintenance_margin(p.side, p.size, m.price, m.mm_bps);
        require!(eq < mm as i128 || eq <= 0, SwingError::NotLiquidatable);
        let size = p.size;
        let reward_cap = (notional(size, m.price) as u128 * m.liq_fee_bps as u128 / BPS as u128) as u64;
        let reward = reward_cap.min(eq.max(0) as u64);
        // owner gets nothing; liquidator gets reward; rest of equity goes to LPs
        let _ = reduce(m, p, size, 0, 2)?;
        // `reduce` credited the whole collateral (minus 0 payout) to the pool; pay reward out of it
        m.pool_balance -= reward as i64;
        m.liquidations += 1;
        pay_from_vault(m, &ctx.accounts.vault, &ctx.accounts.liquidator_usdc, &ctx.accounts.token_program, reward)?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// helpers

fn index_for(m: &Market, side: u8) -> u128 {
    if side == SIDE_LONG { m.funding_index_long } else { m.funding_index_short }
}

fn accrue_funding(m: &mut Market, now: i64) {
    let end = if m.status == STATUS_ACTIVE { now } else { m.last_funding_ts };
    let dt = end - m.last_funding_ts;
    if dt > 0 {
        let (dl, ds) = funding_deltas(m.oi_long, m.oi_short, dt, m.funding_k);
        m.funding_index_long += dl;
        m.funding_index_short += ds;
        m.last_funding_ts = end;
    }
}

/// LP pool value = cash owned by the pool minus traders' unrealised profit.
fn pool_value(m: &Market) -> i128 {
    m.pool_balance as i128 - traders_unrealised(m.oi_long, m.long_cost, m.oi_short, m.short_cost, m.price)
}

/// Worst-case amount the pool could owe on net skew (if odds go to 0 or 1 against it).
fn net_skew_notional(m: &Market) -> u64 {
    // longs win (1 - p) per share, shorts win p per share; pool owes the net
    let long_up = max_loss(SIDE_SHORT, m.oi_long, m.price); // what longs gain if p->1
    let short_up = max_loss(SIDE_LONG, m.oi_short, m.price); // what shorts gain if p->0
    let a = long_up.saturating_sub(short_up.min(long_up));
    let b = short_up.saturating_sub(long_up.min(short_up));
    a.max(b)
}

/// Shrinks a position by `size`, realises pnl & funding, credits pool, returns payout to owner.
/// kind: 1 = close, 2 = liquidation (payout forced to 0)
fn reduce(m: &mut Market, p: &mut Position, size: u64, fee: u64, kind: u8) -> Result<u64> {
    let side = p.side;
    let owed_total = funding_owed(p.size, index_for(m, side), p.funding_snapshot);
    let coll_part = ((p.collateral as u128) * size as u128 / p.size as u128) as u64;
    let owed_part = owed_total * size as u128 / p.size as u128;
    let pnl_part = pnl(side, size, p.entry_price, m.price);
    let eq = equity(coll_part, pnl_part, owed_part) - fee as i128;
    let payout = if kind == 2 { 0 } else { eq.max(0) as u64 };
    // aggregates
    let cost = (size as u128) * (p.entry_price as u128) / PPM as u128;
    if side == SIDE_LONG {
        m.oi_long -= size;
        m.long_cost = m.long_cost.saturating_sub(cost);
    } else {
        m.oi_short -= size;
        m.short_cost = m.short_cost.saturating_sub(cost);
    }
    m.total_collateral -= coll_part;
    // pool absorbs everything not paid out (fee, funding, trader loss; or pays trader profit)
    m.pool_balance += coll_part as i64 - payout as i64;
    m.fees_collected += fee;
    if kind == 1 {
        m.volume += notional(size, m.price);
        m.trades += 1;
    }
    // remaining position keeps its share of collateral; funding settled for the closed part only
    let remaining = p.size - size;
    if remaining > 0 {
        // pay the remaining part's funding too so snapshot can reset cleanly
        let owed_rest = (owed_total - owed_part) as u64;
        let mut coll_rest = p.collateral - coll_part;
        let paid = owed_rest.min(coll_rest);
        coll_rest -= paid;
        m.total_collateral -= paid;
        m.pool_balance += paid as i64;
        p.collateral = coll_rest;
        p.funding_snapshot = index_for(m, side);
    } else {
        p.collateral = 0;
        p.entry_price = 0;
    }
    p.size = remaining;
    p.realized_pnl += pnl_part as i64;
    emit!(TradeEvent {
        market: p.market,
        owner: p.owner,
        side,
        size,
        price: m.price,
        collateral: coll_part,
        fee,
        kind,
        pnl: pnl_part as i64,
    });
    Ok(payout)
}

fn pay_from_vault<'info>(
    m: &Account<'info, Market>,
    vault: &Account<'info, TokenAccount>,
    to: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let mk = m.key();
    let seeds: &[&[u8]] = &[VAULT_SEED, mk.as_ref(), &[m.vault_bump]];
    token::transfer(
        CpiContext::new_with_signer(
            token_program.key(),
            Transfer {
                from: vault.to_account_info(),
                to: to.to_account_info(),
                authority: vault.to_account_info(),
            },
            &[seeds],
        ),
        amount,
    )
}

// ---------------------------------------------------------------------------
// accounts

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct Faucet<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(mut, address = config.usdc_mint)]
    pub usdc_mint: Account<'info, Mint>,
    /// CHECK: PDA mint authority for the devnet test-USDC mint
    #[account(seeds = [FAUCET_SEED], bump)]
    pub faucet_authority: UncheckedAccount<'info>,
    #[account(mut, token::mint = usdc_mint)]
    pub user_usdc: Account<'info, TokenAccount>,
    pub user: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreateMarketArgs {
    pub question: String,
    pub source: String,
    pub resolve_ts: i64,
    pub taper_secs: i64,
    pub lock_secs: i64,
    pub max_leverage_bps: u64,
    pub mm_bps: u64,
    pub fee_bps: u64,
    pub liq_fee_bps: u64,
    pub funding_k: u64,
    pub max_staleness: i64,
    pub jump_bps: u64,
    pub halt_secs: i64,
    pub skew_cap_bps: u64,
    pub initial_price: u64,
}

#[derive(Accounts)]
pub struct CreateMarket<'info> {
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
    #[account(
        init, payer = admin, space = 8 + Market::INIT_SPACE,
        seeds = [MARKET_SEED, &config.market_count.to_le_bytes()], bump
    )]
    pub market: Box<Account<'info, Market>>,
    #[account(
        init, payer = admin, seeds = [VAULT_SEED, market.key().as_ref()], bump,
        token::mint = usdc_mint, token::authority = vault,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = config.usdc_mint)]
    pub usdc_mint: Box<Account<'info, Mint>>,
    #[account(mut)]
    pub admin: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct KeeperMarket<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = keeper)]
    pub config: Account<'info, Config>,
    #[account(mut, has_one = config)]
    pub market: Account<'info, Market>,
    pub keeper: Signer<'info>,
}

#[derive(Accounts)]
pub struct LpAction<'info> {
    #[account(mut, has_one = vault)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = owner, space = 8 + LpPosition::INIT_SPACE,
        seeds = [LP_SEED, market.key().as_ref(), owner.key().as_ref()], bump
    )]
    pub lp: Box<Account<'info, LpPosition>>,
    #[account(mut, token::mint = vault.mint, token::authority = owner)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(side: u8)]
pub struct OpenPosition<'info> {
    #[account(mut, has_one = vault)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        init_if_needed, payer = owner, space = 8 + Position::INIT_SPACE,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref(), &[side]], bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = vault.mint, token::authority = owner)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ModifyPosition<'info> {
    #[account(mut, has_one = vault)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(
        mut, has_one = owner, has_one = market,
        seeds = [POSITION_SEED, market.key().as_ref(), owner.key().as_ref(), &[position.side]], bump = position.bump
    )]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = vault.mint, token::authority = owner)]
    pub user_usdc: Box<Account<'info, TokenAccount>>,
    pub owner: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Liquidate<'info> {
    #[account(mut, has_one = vault)]
    pub market: Box<Account<'info, Market>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, has_one = market)]
    pub position: Box<Account<'info, Position>>,
    #[account(mut, token::mint = vault.mint)]
    pub liquidator_usdc: Box<Account<'info, TokenAccount>>,
    pub liquidator: Signer<'info>,
    pub token_program: Program<'info, Token>,
}

// ---------------------------------------------------------------------------
// state

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub usdc_mint: Pubkey,
    pub faucet_enabled: bool,
    pub market_count: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Market {
    pub id: u64,
    pub config: Pubkey,
    pub vault: Pubkey,
    #[max_len(MAX_QUESTION)]
    pub question: String,
    #[max_len(MAX_SOURCE)]
    pub source: String,
    pub resolve_ts: i64,
    pub taper_secs: i64,
    pub lock_secs: i64,
    pub max_leverage_bps: u64,
    pub mm_bps: u64,
    pub fee_bps: u64,
    pub liq_fee_bps: u64,
    pub funding_k: u64,
    pub max_staleness: i64,
    pub jump_bps: u64,
    pub halt_secs: i64,
    pub skew_cap_bps: u64,
    pub price: u64,
    pub price_ts: i64,
    pub halted_until: i64,
    pub status: u8,
    pub oi_long: u64,
    pub oi_short: u64,
    pub long_cost: u128,
    pub short_cost: u128,
    pub funding_index_long: u128,
    pub funding_index_short: u128,
    pub last_funding_ts: i64,
    pub pool_balance: i64,
    pub lp_shares: u64,
    pub total_collateral: u64,
    pub fees_collected: u64,
    pub volume: u64,
    pub trades: u64,
    pub liquidations: u64,
    pub bump: u8,
    pub vault_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub side: u8,
    pub size: u64,
    pub entry_price: u64,
    pub collateral: u64,
    pub funding_snapshot: u128,
    pub realized_pnl: i64,
    pub opened_ts: i64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct LpPosition {
    pub owner: Pubkey,
    pub market: Pubkey,
    pub shares: u64,
    pub bump: u8,
}

// ---------------------------------------------------------------------------
// events & errors

#[event]
pub struct MarketCreated { pub market: Pubkey, pub id: u64, pub resolve_ts: i64 }
#[event]
pub struct CircuitBreaker { pub market: Pubkey, pub from: u64, pub to: u64, pub halted_until: i64 }
#[event]
pub struct MarketResolved { pub market: Pubkey, pub final_price: u64 }
#[event]
pub struct LpEvent { pub market: Pubkey, pub owner: Pubkey, pub amount: u64, pub shares: u64, pub deposit: bool }
#[event]
pub struct TradeEvent {
    pub market: Pubkey,
    pub owner: Pubkey,
    pub side: u8,
    pub size: u64,
    pub price: u64,
    pub collateral: u64,
    pub fee: u64,
    /// 0 open, 1 close, 2 liquidation
    pub kind: u8,
    pub pnl: i64,
}

#[error_code]
pub enum SwingError {
    #[msg("Faucet disabled")] FaucetDisabled,
    #[msg("Bad amount")] BadAmount,
    #[msg("String too long")] StringTooLong,
    #[msg("Price must be strictly between 0 and 1 (ppm)")] BadPrice,
    #[msg("Bad parameter")] BadParam,
    #[msg("Market is settled")] MarketSettled,
    #[msg("Market not settled")] MarketActive,
    #[msg("Oracle price is stale")] StalePrice,
    #[msg("Circuit breaker: odds just jumped, new risk paused")] CircuitBreaker,
    #[msg("Market is reduce-only before resolution")] ReduceOnly,
    #[msg("Existing position is on the other side")] SideMismatch,
    #[msg("Insufficient margin for this leverage")] InsufficientMargin,
    #[msg("Pool utilisation limit reached")] PoolUtilisation,
    #[msg("No open position")] NoPosition,
    #[msg("Position is healthy")] NotLiquidatable,
    #[msg("Math overflow")] Overflow,
}

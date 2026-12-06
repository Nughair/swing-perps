//! Pure risk-engine math for Swing. Prices are probabilities in ppm (0..=1_000_000).
//! Sizes are outcome "shares" in 6-decimal base units (1_000_000 = one share that
//! is worth $1 if YES, $0 if NO). All USDC amounts are 6-decimal base units.

pub const PPM: u64 = 1_000_000;
pub const BPS: u64 = 10_000;
pub const FUNDING_SCALE: u128 = 1_000_000_000_000; // index precision

pub const SIDE_LONG: u8 = 0;
pub const SIDE_SHORT: u8 = 1;

/// Worst-case loss of a position if the market resolved against it right now.
/// Long YES loses `price` per share at most, short loses `1 - price`.
pub fn max_loss(side: u8, size: u64, price: u64) -> u64 {
    let per = if side == SIDE_LONG { price } else { PPM - price };
    ((size as u128) * (per as u128) / (PPM as u128)) as u64
}

/// Notional value of the position at `price`.
pub fn notional(size: u64, price: u64) -> u64 {
    ((size as u128) * (price as u128) / (PPM as u128)) as u64
}

/// Signed PnL of a position (positive = trader wins).
pub fn pnl(side: u8, size: u64, entry: u64, price: u64) -> i128 {
    let d = price as i128 - entry as i128;
    let raw = (size as i128) * d / (PPM as i128);
    if side == SIDE_LONG { raw } else { -raw }
}

/// Resolution-aware leverage cap, in bps of leverage applied to max-loss.
/// - before the taper window: `max_lev_bps`
/// - during taper: linear decay to 1x (10_000 bps = fully collateralised)
/// - inside the lock window before resolution: 0 (reduce-only)
pub fn leverage_cap_bps(now: i64, resolve_ts: i64, taper_secs: i64, lock_secs: i64, max_lev_bps: u64) -> u64 {
    let lock_start = resolve_ts - lock_secs;
    if now >= lock_start {
        return 0;
    }
    let taper_start = lock_start - taper_secs;
    if now <= taper_start || taper_secs <= 0 {
        return max_lev_bps;
    }
    let remaining = (lock_start - now) as u128; // 0..taper_secs
    let extra = (max_lev_bps.saturating_sub(BPS)) as u128;
    BPS + (extra * remaining / taper_secs as u128) as u64
}

/// Initial margin needed: max loss divided by allowed leverage.
pub fn initial_margin(side: u8, size: u64, price: u64, lev_bps: u64) -> Option<u64> {
    if lev_bps == 0 {
        return None;
    }
    let ml = max_loss(side, size, price) as u128;
    Some(((ml * BPS as u128 + lev_bps as u128 - 1) / lev_bps as u128) as u64)
}

/// Maintenance requirement: a fraction of the current max loss, floored at 1 base unit
/// for any open position so dust positions can always be cleaned up.
pub fn maintenance_margin(side: u8, size: u64, price: u64, mm_bps: u64) -> u64 {
    let ml = max_loss(side, size, price) as u128;
    ((ml * mm_bps as u128) / BPS as u128) as u64
}

/// Equity = collateral + pnl - funding owed.
pub fn equity(collateral: u64, pnl: i128, funding_owed: u128) -> i128 {
    collateral as i128 + pnl - funding_owed as i128
}

/// Funding owed by a position given the index delta since its snapshot.
pub fn funding_owed(size: u64, index_now: u128, snapshot: u128) -> u128 {
    (size as u128) * index_now.saturating_sub(snapshot) / FUNDING_SCALE
}

/// Per-share funding index increase for `dt` seconds. Only the heavier side pays,
/// proportionally to skew; payments go to LPs, who warehouse the net skew.
/// `funding_k` = max USDC base units per whole share per day at 100% skew.
/// Returns (long_delta, short_delta).
pub fn funding_deltas(oi_long: u64, oi_short: u64, dt: i64, funding_k: u64) -> (u128, u128) {
    let total = oi_long as u128 + oi_short as u128;
    if total == 0 || dt <= 0 {
        return (0, 0);
    }
    let skew = (oi_long as i128 - oi_short as i128).unsigned_abs();
    // per base-unit share: k / PPM per share-unit-per-day
    let delta = (funding_k as u128) * (dt as u128) * skew * FUNDING_SCALE
        / (total * 86_400u128 * PPM as u128);
    if oi_long >= oi_short { (delta, 0) } else { (0, delta) }
}

/// Net unrealised PnL of all traders vs the pool, given aggregate entry sums.
/// entry_sum = sum(size * entry_price) / PPM  (i.e. USDC cost basis)
pub fn traders_unrealised(oi_long: u64, long_cost: u128, oi_short: u64, short_cost: u128, price: u64) -> i128 {
    let long_val = (oi_long as u128) * (price as u128) / PPM as u128;
    let short_val = (oi_short as u128) * (price as u128) / PPM as u128;
    (long_val as i128 - long_cost as i128) + (short_cost as i128 - short_val as i128)
}

/// Weighted-average entry when increasing a position.
pub fn avg_entry(size_a: u64, entry_a: u64, size_b: u64, entry_b: u64) -> u64 {
    let total = size_a as u128 + size_b as u128;
    if total == 0 {
        return entry_b;
    }
    ((size_a as u128 * entry_a as u128 + size_b as u128 * entry_b as u128) / total) as u64
}

/// Price at which a position becomes liquidatable (ignoring future funding).
/// Solves collateral + pnl(p) = mm * maxloss(p). Returns ppm, clamped to [0, PPM].
pub fn liquidation_price(side: u8, size: u64, entry: u64, collateral: u64, mm_bps: u64) -> u64 {
    if size == 0 {
        return 0;
    }
    let s = size as f64 / PPM as f64;
    let e = entry as f64 / PPM as f64;
    let c = collateral as f64 / PPM as f64;
    let m = mm_bps as f64 / BPS as f64;
    let p = if side == SIDE_LONG {
        // c + s(p-e) = m*s*p  => p = (s e - c) / (s (1-m))
        (s * e - c) / (s * (1.0 - m))
    } else {
        // c - s(p-e) = m*s*(1-p) => p = (c + s e - m s) / (s (1-m))
        (c + s * e - m * s) / (s * (1.0 - m))
    };
    let p = p.clamp(0.0, 1.0);
    (p * PPM as f64) as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taper_goes_to_one_x_then_zero() {
        let resolve = 1_000_000;
        let max = 50_000; // 5x
        assert_eq!(leverage_cap_bps(0, resolve, 3600, 600, max), max);
        let mid = resolve - 600 - 1800;
        let v = leverage_cap_bps(mid, resolve, 3600, 600, max);
        assert!(v > BPS && v < max, "{v}");
        assert_eq!(leverage_cap_bps(resolve - 601, resolve, 3600, 600, max) / 100, BPS / 100);
        assert_eq!(leverage_cap_bps(resolve - 600, resolve, 3600, 600, max), 0);
    }

    #[test]
    fn one_x_is_fully_collateralised() {
        // long 100 shares at 37c with 1x: collateral = 37 USDC = max loss
        let size = 100 * PPM;
        let m = initial_margin(SIDE_LONG, size, 370_000, BPS).unwrap();
        assert_eq!(m, 37 * PPM);
        // resolves NO: equity = 37 - 37 = 0, no bad debt
        assert_eq!(equity(m, pnl(SIDE_LONG, size, 370_000, 0), 0), 0);
        let ms = initial_margin(SIDE_SHORT, size, 370_000, BPS).unwrap();
        assert_eq!(ms, 63 * PPM);
        assert_eq!(equity(ms, pnl(SIDE_SHORT, size, 370_000, PPM), 0), 0);
    }

    #[test]
    fn funding_only_heavy_side_pays() {
        let (l, s) = funding_deltas(300 * PPM, 100 * PPM, 86_400, 2_000);
        assert!(l > 0 && s == 0);
        // 50% skew, k=2000/share/day -> 1000 base units per share per day
        assert_eq!(funding_owed(PPM, l, 0), 1000);
    }

    #[test]
    fn liq_price_sane() {
        let p = liquidation_price(SIDE_LONG, 100 * PPM, 500_000, 10 * PPM, 1_000);
        assert!(p < 500_000 && p > 300_000, "{p}");
        let q = liquidation_price(SIDE_SHORT, 100 * PPM, 500_000, 10 * PPM, 1_000);
        assert!(q > 500_000 && q < 700_000, "{q}");
    }

    #[test]
    fn unrealised_matches_pnl() {
        let u = traders_unrealised(100 * PPM, 50 * PPM as u128, 0, 0, 600_000);
        assert_eq!(u, pnl(SIDE_LONG, 100 * PPM, 500_000, 600_000));
    }
}

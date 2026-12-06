# Swing — perps on the odds

**Trade the swing in a prediction market's probability with leverage, no expiry, exit any minute.**
Swing is a Solana program + web app that lists *perpetual futures whose price is a market's YES odds*
(e.g. "Will Bitcoin dip to $40k by Dec 31?" at 53%). Go long or short the odds against an LP pool.
The risk engine knows that prediction markets **resolve**: margin is charged on worst-case loss, leverage
tapers to 1× as resolution approaches, and a circuit breaker halts new risk when news makes the odds jump.

- Live app (devnet): **https://nughair.github.io/swing-perps/** _(connect Solflare/Phantom on devnet → "+ test USDC")_
- Program (devnet): `EqENPkUxF9Fw3fTCiuL9bVT6Nk6x5ESHviEBAWezgCYr`
- Demo video: _see submission_
- Everything in this repo was built during the hackathon (1–8 Dec 2026).

---

## The problem

Prediction markets got huge, but the product is still "buy a share, wait for the ending".

1. **Capital is locked 1:1 until resolution.** A $0.53 share ties up $0.53 for weeks or months.
2. **Most of the action happens *before* the ending.** Odds swing 10–30 points on news, polls, matches,
   price moves. Traders who have a view on the *next move* ("this should be 60%, not 53%") have no
   efficient instrument: they pay the full spread, can't lever, and sit through time decay of attention.
3. **Perp traders can't touch event risk.** On Solana there are deep perp venues for SOL, BTC, memes — but
   no clean way to lever an election, a Fed decision or a box-office race.

## The product

Swing turns any binary market into a perp on its probability:

| | Prediction market share | **Swing odds-perp** |
|---|---|---|
| Capital for $100 of exposure at 53% | $53 | **$10.60** at 5× (margin on max loss) |
| Exit before resolution | thin book, spread | any time at the oracle price |
| Short the odds | buy NO (another market) | one click |
| Leverage | none | up to 5×, decaying to 1× into resolution |
| Counterparty | order book | LP pool (earns fees, funding, liq. remainders) |

Web app: market list with live odds mirrored from Polymarket, 7-day odds chart with your entry and
liquidation lines, a trade ticket that speaks in "odds UP / odds DOWN" and shows "+10pt → +$X", a live
risk panel (taper curve, circuit-breaker state, funding direction, OI), positions, LP tab, and an
on-chain activity feed parsed from program events.

## Why this is safe to lever — the risk engine

Odds are bounded in [0, 1]. Swing uses that instead of fighting it.

1. **Margin on worst-case loss, not notional.** A long of `s` shares at price `p` can lose at most `s·p`;
   a short at most `s·(1−p)`. Initial margin = `maxLoss / L`. At `L = 1` a position is fully funded and
   **cannot create bad debt even if the market resolves against it instantly.**
2. **Resolution-aware leverage taper.** Each market stores its resolution time. The leverage cap is
   `maxL` until `taper` before the lock window, then decays linearly to **1×**; the final `lock` hours are
   **reduce-only**. Jump-to-resolution risk — the thing that kills naive event perps — is pushed onto the
   period where everyone is already fully collateralised.
3. **Circuit breaker.** If one oracle update moves the odds by ≥ `jump_bps` (12 pts on devnet), new
   positions are halted for `halt_secs`; closes and liquidations keep working. News shows up in
   prediction markets as jumps, not drifts.
4. **Skew-only funding to LPs.** Only the crowded side pays, proportional to skew
   (`k · |OI_L − OI_S| / (OI_L + OI_S)` per share per day), straight into the pool that warehouses the
   imbalance. A balanced book pays no funding.
5. **LP protection.** Opens are rejected if the pool's worst-case net exposure would exceed
   `skew_cap_bps` of pool value; LP withdrawals that would breach it are blocked. LP share price is
   marked to the oracle (pool cash − traders' unrealised PnL), so deposits/withdrawals are fair.
6. **Permissionless liquidation** below `mm_bps` of current max loss (10%), with a 1% notional bonus
   capped by remaining equity; anything left goes to LPs.
7. **Early resolution** (the event happens before the scheduled date) settles every position at 0 or 1;
   holders call `close_position` with no fee.

All of this is ~900 lines of Anchor (incl. tests) in [`programs/swing/src`](programs/swing/src) with the pure math in
[`math.rs`](programs/swing/src/math.rs) (unit-tested) and an end-to-end scenario in
[`scripts/e2e.ts`](scripts/e2e.ts).

## Architecture

```
Polymarket CLOB / Gamma API ──► keeper (scripts/keeper.ts) ──push_price / resolve_market──►  Swing program (Anchor)
                                         │                                                    ├─ Config (admin, keeper, test-USDC mint)
                                         └── liquidation sweep ──liquidate──────────────────► ├─ Market (odds, taper, OI, funding idx, pool)
Web app (Vite + React + wallet-adapter) ──open/close/add/lp/faucet──────────────────────────► ├─ Position PDA (owner, side)
                                       ◄── accounts + TradeEvent logs ─────────────────────── └─ LpPosition PDA, vault (PDA token acct)
```

Instructions: `init_config`, `faucet` (devnet test USDC), `create_market`, `push_price`, `resolve_market`,
`lp_deposit`, `lp_withdraw`, `open_position`, `add_collateral`, `close_position`, `liquidate`.

## Why Solana

Odds move in seconds when news breaks. An odds-perp needs sub-second, sub-cent transactions so the oracle
can update on every meaningful move, liquidators can act before equity goes negative, and retail can
open a $20 position without fees eating it. Solana is also where the new wave of on-chain prediction
markets (and pm-AMM style outcome-token AMMs) is being built — Swing can index those directly instead of
an off-chain venue.

## Honest limitations (devnet build)

- **Oracle:** a keeper mirrors Polymarket's midpoint and signs updates (trusted, like an early Pyth
  publisher set). Production: multiple publishers / Switchboard On-Demand jobs, or index a Solana-native
  market (e.g. a pm-AMM pool) and use TWAP + confidence bands.
- **Pricing:** trades fill at the oracle price + 0.3% fee; no price-impact curve yet (planned: skew-based
  impact so arbitrageurs keep the pool balanced).
- **Collateral:** a devnet test-USDC with a public faucet. No real money anywhere.
- Unaudited hackathon code.

## Run it yourself

```bash
# prerequisites: agave/solana CLI 4.x, anchor 1.2.2, rust 1.89, node 22+
cargo test -p swing --lib            # risk-engine unit tests
anchor build
solana-test-validator --reset --bpf-program EqENPkUxF9Fw3fTCiuL9bVT6Nk6x5ESHviEBAWezgCYr target/deploy/swing.so &
npm i && npx tsx scripts/e2e.ts      # full scenario: LP, long/short, margin rejects, circuit breaker, liquidation, early resolution, LP exit
npx tsx scripts/bootstrap.ts         # mirror 5 live Polymarket markets + seed LP
npx tsx scripts/keeper.ts            # oracle + liquidations
cd web && npm i --legacy-peer-deps && npm run dev   # http://localhost:5173 (?burner=1 for an in-browser test wallet)
```

`scripts/demo-traders.ts` runs a few clearly-labelled demo wallets that trade test USDC so the devnet
app shows live activity.

## Roadmap

1. Skew-based price impact + per-market OI caps from LP depth.
2. Decentralised odds oracle (multiple publishers, Switchboard On-Demand) and Solana-native indices.
3. Cross-margin across correlated markets (e.g. all "BTC dips to X" strikes).
4. Market creation by anyone with LP bootstrapping; insurance fund from a fee slice.
5. Mobile-first ticket (Solflare in-app browser) and Blinks: "Long these odds" from any post.

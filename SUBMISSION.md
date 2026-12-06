# Submission form copy — Swing

**Project name:** Swing

**Tagline (one line):** Perps on the odds: trade the swing in prediction-market probabilities with leverage, no expiry, and a risk engine that knows the market will resolve.

**Description:**
Prediction markets pay only at the ending and lock $0.53 for every $0.53 share, yet most of the action happens before the ending. This week "Will Bitcoin dip to $40k by Dec 31?" went 8% → 70%+ → ~50%. Swing lists perpetual futures on a market's YES odds, so you can go long or short that probability with up to 5× leverage, exit any minute, and never wait months for an outcome. LPs take the other side of net skew and earn fees, funding and liquidation remainders.

Event perps usually die on jump-to-resolution risk. Swing's Anchor program handles it in a few ways:
- Margin is charged on worst-case loss (odds → 0 or 1), not notional. At 1× a position is fully funded and can't create bad debt.
- Leverage tapers linearly to 1× in the final week before the scheduled resolution, then the market goes reduce-only.
- A circuit breaker halts new risk when one oracle update jumps by 12+ points.
- Only the crowded side pays funding, and it goes straight to LPs.
- There's a skew cap tied to pool value, permissionless liquidations, and early-resolution settlement.

Live on devnet with 5 markets mirrored from Polymarket by a keeper (oracle + liquidation sweeps). The web app shows a 7-day odds chart with your entry and liquidation lines, a ticket that reads "odds UP / DOWN" with "+10pt → +$X" previews, live risk state (taper curve, breaker, funding, OI), positions, LP and an on-chain event feed. Test USDC faucet built in. Works with Solflare/Phantom/Backpack on devnet.

**Built during the hackathon:** everything in the repo: Anchor program (≈900 lines incl. unit tests), TS SDK, e2e scenario, keeper, demo-trader bot, web app. Uses open-source Anchor, wallet-adapter and the Polymarket public API as the odds reference.

**Why Solana:** odds move in seconds on news. An odds-perp needs cheap, sub-second oracle updates and liquidations, and $20 positions that fees don't eat. Solana is also where native prediction markets and outcome-token AMMs are being built, so they can become direct indices.

**Links:**
- GitHub: https://github.com/Nughair/swing-perps
- Live demo (devnet): https://nughair.github.io/swing-perps/
- Video: (demo mp4 in the repo release, or uploaded link)

**Sponsor tracks:** none needed (main track). Optionally mention OrbitFlare/Helius only if used.

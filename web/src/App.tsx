import { useMemo, useState, useEffect } from "react";
import { useAnchorWallet, useWallet } from "@solana/wallet-adapter-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { AnchorProvider } from "@anchor-lang/core";
import { Transaction } from "@solana/web3.js";
import {
  connection, useMarkets, usePositions, useUsdcBalance, useActivity, ensureAtaIx, USDC_MINT, CLUSTER_LABEL,
  BN, pda, getProgram, type MarketRow,
} from "./chain";
import {
  PPM, BPS, SIDE_LONG, SIDE_SHORT, leverageCapBps, initialMargin, liquidationPrice, maxLoss, notional,
} from "@sdk/swing";
import { Chart, TaperChart } from "./charts";
import { getBurner } from "./burner";

const usd = (base: number, dp = 2) => (base / 1e6).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
const pct = (ppm: number, dp = 1) => (ppm / 1e4).toFixed(dp) + "%";
const short = (s: string) => s.slice(0, 4) + "…" + s.slice(-4);
function until(ts: number) {
  const d = ts - Date.now() / 1000;
  if (d <= 0) return "now";
  const days = Math.floor(d / 86400), h = Math.floor((d % 86400) / 3600), m = Math.floor((d % 3600) / 60);
  return days > 0 ? `${days}d ${h}h` : h > 0 ? `${h}h ${m}m` : `${m}m`;
}
function useNow(ms = 1000) {
  const [n, setN] = useState(Date.now() / 1000);
  useEffect(() => { const t = setInterval(() => setN(Date.now() / 1000), ms); return () => clearInterval(t); }, [ms]);
  return n;
}

export default function App() {
  const burner = useMemo(() => getBurner(), []);
  const adapterWallet = useAnchorWallet();
  const wallet = adapterWallet || (burner as any);
  const publicKey = wallet?.publicKey || null;
  const [tick, setTick] = useState(0);
  const { markets, err, reload } = useMarkets();
  const [sel, setSel] = useState(0);
  const [toast, setToast] = useState<{ kind: "ok" | "err" | "info"; msg: string; sig?: string } | null>(null);
  const [tab, setTab] = useState<"trade" | "lp">("trade");
  const usdcBal = useUsdcBalance(publicKey, tick);
  const { positions, lps } = usePositions(publicKey, markets, tick);
  const activity = useActivity(Math.floor(tick / 2));
  const now = useNow();
  const m = markets.find((x) => x.id === sel) || markets[0];
  const program = useMemo(() => (wallet ? getProgram(new AnchorProvider(connection, wallet, { commitment: "confirmed" })) : null), [wallet]);
  useEffect(() => { const t = setInterval(() => setTick((x) => x + 1), 15000); return () => clearInterval(t); }, []);

  async function run(label: string, build: (p: NonNullable<typeof program>, ata: any) => Promise<any>) {
    if (!program || !publicKey) { setToast({ kind: "err", msg: "Connect a wallet (devnet) first." }); return; }
    try {
      setToast({ kind: "info", msg: label + "…" });
      const { ata, ix } = await ensureAtaIx(publicKey);
      const builder = await build(program, ata);
      if (ix) builder.preInstructions([ix]);
      const sig = await builder.rpc();
      setToast({ kind: "ok", msg: label + " confirmed", sig });
      await reload(); setTick((x) => x + 1);
    } catch (e: any) {
      const msg = e?.error?.errorMessage || e?.message || String(e);
      setToast({ kind: "err", msg: msg.includes("0x1") && msg.includes("insufficient") ? "Not enough test USDC — hit the faucet." : msg.slice(0, 220) });
    }
  }
  const faucet = () => run("Minting 1,000 test USDC", async (p, ata) =>
    p.methods.faucet(new BN(1_000_000_000)).accounts({ usdcMint: USDC_MINT, userUsdc: ata, user: publicKey } as any));

  const totals = markets.reduce((a, x) => ({
    oi: a.oi + notional(x.oiLong, x.price) + notional(x.oiShort, x.price), vol: a.vol + x.volume, tvl: a.tvl + Math.max(0, x.poolValue), trades: a.trades + x.trades,
  }), { oi: 0, vol: 0, tvl: 0, trades: 0 });

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <svg width="30" height="30" viewBox="0 0 32 32"><rect width="32" height="32" fill="#111" /><path d="M4 22 C10 22 10 10 16 10 S22 22 28 22" stroke="#ff5a1f" strokeWidth="3.5" fill="none" /></svg>
          <span className="word">Swing</span>
          <span className="tag">perps on the odds</span>
        </div>
        <div className="topr">
          <span className="pill">{CLUSTER_LABEL}</span>
          {publicKey && <span className="bal">{usdcBal === null ? "…" : usd(usdcBal)} tUSDC</span>}
          {publicKey && <button className="ghost" onClick={faucet}>+ test USDC</button>}
          {burner && !adapterWallet ? <span className="pill">burner {short(burner.publicKey.toBase58())}</span> : <WalletMultiButton />}
        </div>
      </header>

      <section className="hero">
        <h1>Trade the <em>swing</em> in the odds,<br />not just the ending.</h1>
        <p>Prediction markets only pay at resolution and lock capital 1:1. Swing lists perpetual futures on a market's
          probability, so you can go long or short <b>"Bitcoin dips to $40k: 53% → 60%"</b> with leverage, exit any minute, and never
          wait months for an outcome. The risk engine knows the market will resolve: leverage tapers to 1× as the date nears.</p>
        {(() => {
          let best: any = null;
          for (const x of markets) {
            const h = x.pm?.history || []; if (h.length < 10) continue;
            const ps = h.map((q) => q.p); const lo = Math.min(...ps), hi = Math.max(...ps);
            if (!best || hi - lo > best.range) {
              const first = ps[0], last = ps[ps.length - 1];
              const ext = Math.abs(hi - first) > Math.abs(lo - first) ? hi : lo;
              best = { range: hi - lo, q: x.question, first, ext, last };
            }
          }
          return best && best.range > 0.08 ? <p className="hook">This week, <i>“{best.q}”</i> went <b>{(best.first * 100).toFixed(0)}% → {(best.ext * 100).toFixed(0)}% → {(best.last * 100).toFixed(0)}%</b>. A share only pays at the end. Every one of those moves is tradable here.</p> : null;
        })()}
        <div className="stats">
          <div><span>Open interest</span><b>${usd(totals.oi, 0)}</b></div>
          <div><span>Volume</span><b>${usd(totals.vol, 0)}</b></div>
          <div><span>LP liquidity</span><b>${usd(totals.tvl, 0)}</b></div>
          <div><span>Trades</span><b>{totals.trades}</b></div>
        </div>
      </section>

      {err && <div className="banner err">RPC error: {err}</div>}
      {!markets.length && !err && <div className="banner">Loading markets from {CLUSTER_LABEL}…</div>}

      {m && (
        <main className="grid">
          <aside className="mlist">
            <div className="h">Markets <small>odds mirrored from Polymarket</small></div>
            {markets.map((x) => {
              const lev = leverageCapBps(now, x.resolveTs, x.taperSecs, x.lockSecs, x.maxLeverageBps);
              return (
                <button key={x.id} className={"mrow" + (x.id === m.id ? " on" : "")} onClick={() => setSel(x.id)}>
                  <div className="q">{x.question}</div>
                  <div className="mrow-b">
                    <span className="odds">{pct(x.price, 1)}</span>
                    {x.pm && x.pm.change24h !== 0 && <span className={x.pm.change24h > 0 ? "up" : "dn"}>{x.pm.change24h > 0 ? "▲" : "▼"}{Math.abs(x.pm.change24h * 100).toFixed(1)}</span>}
                    <span className="mut">{x.status === 1 ? "settled" : lev === 0 ? "reduce-only" : `${(lev / BPS).toFixed(1)}× max`}</span>
                    <span className="mut">{x.status === 1 ? (x.price === PPM ? "YES" : "NO") : until(x.resolveTs)}</span>
                  </div>
                </button>
              );
            })}
          </aside>

          <section className="center">
            <MarketHeader m={m} now={now} />
            <div className="card chartcard">
              <Chart history={m.pm?.history || []} onchain={m.price} entries={positions.filter((p) => p.market.id === m.id).map((p) => ({ p: p.entry, side: p.side }))} liqs={positions.filter((p) => p.market.id === m.id).map((p) => p.liqPrice)} />
              <div className="chartfoot">
                <span>Polymarket 7d · {m.pm ? <a href={m.pm.url} target="_blank">reference {(m.pm.price * 100).toFixed(1)}%</a> : "—"}</span>
                <span>On-chain oracle {pct(m.price, 2)} · updated {Math.max(0, Math.round(now - m.priceTs))}s ago</span>
              </div>
            </div>
            <RiskPanel m={m} now={now} />
            <Positions positions={positions} lps={lps} run={run} publicKey={publicKey} />
            <ActivityFeed items={activity} markets={markets} />
          </section>

          <aside className="ticket">
            <div className="tabs">
              <button className={tab === "trade" ? "on" : ""} onClick={() => setTab("trade")}>Trade</button>
              <button className={tab === "lp" ? "on" : ""} onClick={() => setTab("lp")}>Provide liquidity</button>
            </div>
            {tab === "trade" ? <Ticket m={m} now={now} run={run} connected={!!publicKey} bal={usdcBal} /> : <LpPanel m={m} lps={lps} run={run} connected={!!publicKey} />}
            <HowItWorks />
          </aside>
        </main>
      )}

      {toast && (
        <div className={"toast " + toast.kind} onClick={() => setToast(null)}>
          {toast.msg}
          {toast.sig && <> · <a href={`https://explorer.solana.com/tx/${toast.sig}?cluster=${CLUSTER_LABEL === "devnet" ? "devnet" : "custom"}`} target="_blank">view tx</a></>}
        </div>
      )}
      <footer>
        Built for the Solana Foundation Perps & Prediction Markets hackathon · program <a href={`https://explorer.solana.com/address/EqENPkUxF9Fw3fTCiuL9bVT6Nk6x5ESHviEBAWezgCYr?cluster=devnet`} target="_blank">EqEN…gCYr</a> · test USDC only, no real money · odds reference: Polymarket public API
      </footer>
    </div>
  );
}

function MarketHeader({ m, now }: { m: MarketRow; now: number }) {
  const halted = now < m.haltedUntil;
  return (
    <div className="mhead">
      <div>
        <div className="eyebrow">Market #{m.id} · resolves {new Date(m.resolveTs * 1000).toUTCString().slice(5, 16)}</div>
        <h2>{m.question}</h2>
      </div>
      <div className="bigodds">
        <b>{pct(m.price, 1)}</b>
        <span>{m.status === 1 ? "settled" : halted ? "⚠ circuit breaker" : "YES odds"}</span>
      </div>
    </div>
  );
}

function RiskPanel({ m, now }: { m: MarketRow; now: number }) {
  const lev = leverageCapBps(now, m.resolveTs, m.taperSecs, m.lockSecs, m.maxLeverageBps);
  const halted = now < m.haltedUntil;
  const skew = m.oiLong + m.oiShort > 0 ? (m.oiLong - m.oiShort) / (m.oiLong + m.oiShort) : 0;
  const longN = notional(m.oiLong, m.price), shortN = notional(m.oiShort, m.price);
  const tot = Math.max(1, longN + shortN);
  return (
    <div className="card risk">
      <div className="risk-col">
        <div className="h">Resolution-aware leverage</div>
        <TaperChart m={m} now={now} />
        <p className="mut small">Max {(m.maxLeverageBps / BPS).toFixed(0)}× until {Math.round(m.taperSecs / 86400)}d before resolution, then linear to 1× (fully collateralised: no bad debt possible), reduce-only for the final {Math.round(m.lockSecs / 3600)}h. Now: <b>{lev === 0 ? "reduce-only" : (lev / BPS).toFixed(2) + "×"}</b></p>
      </div>
      <div className="risk-col">
        <div className="h">Live risk state</div>
        <dl>
          <dt>Circuit breaker</dt><dd className={halted ? "dn" : "up"}>{halted ? `tripped · ${Math.ceil(m.haltedUntil - now)}s` : `armed · trips on ${m.jumpBps / 100}pt jump`}</dd>
          <dt>Funding</dt><dd>{Math.abs(skew) < 0.01 ? "balanced · none" : `${skew > 0 ? "longs" : "shorts"} pay LPs · ${(Math.abs(skew) * 0.2).toFixed(3)}¢/share/day`}</dd>
          <dt>Open interest</dt><dd><div className="oibar"><i style={{ width: `${(longN / tot) * 100}%` }} /></div>${usd(longN, 0)} long · ${usd(shortN, 0)} short</dd>
          <dt>LP pool</dt><dd>${usd(m.poolValue, 0)} · fees ${usd(m.feesCollected)}</dd>
          <dt>Maintenance</dt><dd>{m.mmBps / 100}% of max loss · liq. bonus {m.liqFeeBps / 100}%</dd>
          <dt>Liquidations</dt><dd>{m.liquidations}</dd>
        </dl>
      </div>
    </div>
  );
}

function Ticket({ m, now, run, connected, bal }: any) {
  const [side, setSide] = useState(SIDE_LONG);
  const [coll, setColl] = useState("50");
  const levCap = leverageCapBps(now, m.resolveTs, m.taperSecs, m.lockSecs, m.maxLeverageBps) / BPS;
  const [lev, setLev] = useState(3);
  const L = Math.min(lev, levCap);
  const c = Math.max(0, Number(coll) || 0) * 1e6;
  const fee = m.feeBps / BPS;
  const perShareMaxLoss = (side === SIDE_LONG ? m.price : PPM - m.price) / PPM;
  // collateral c covers maxloss/L; size such that c = size*perShare/L
  const size = perShareMaxLoss > 0 && L > 0 ? Math.floor((c * L) / perShareMaxLoss * 0.999) : 0;
  const feeAmt = notional(size, m.price) * fee;
  const liq = liquidationPrice(side, size, m.price, c, m.mmBps);
  const up10 = (size * 0.1), dir = side === SIDE_LONG ? 1 : -1;
  const disabled = !connected || m.status === 1 || levCap === 0 || now < m.haltedUntil || size === 0;
  const reason = m.status === 1 ? "Market settled" : levCap === 0 ? "Reduce-only before resolution" : now < m.haltedUntil ? "Circuit breaker — odds just jumped" : !connected ? "Connect wallet" : "";
  const open = () => run(`${side === SIDE_LONG ? "Long" : "Short"} ${(size / 1e6).toFixed(0)} shares`, async (p: any, ata: any) =>
    p.methods.openPosition(side, new BN(size), new BN(Math.round(c))).accounts({
      market: m.pubkey, position: pda.position(m.pubkey, p.provider.publicKey, side), userUsdc: ata, owner: p.provider.publicKey,
    }));
  return (
    <div className="tk">
      <div className="seg">
        <button className={side === SIDE_LONG ? "on long" : ""} onClick={() => setSide(SIDE_LONG)}>Odds UP ↑<small>long YES</small></button>
        <button className={side === SIDE_SHORT ? "on short" : ""} onClick={() => setSide(SIDE_SHORT)}>Odds DOWN ↓<small>short YES</small></button>
      </div>
      <label>Collateral (tUSDC)<input inputMode="decimal" value={coll} onChange={(e) => setColl(e.target.value)} /></label>
      {bal !== null && <div className="mut small">wallet {usd(bal)} tUSDC</div>}
      <label>Leverage <b>{L.toFixed(1)}×</b> <span className="mut small">cap now {levCap.toFixed(2)}×</span>
        <input type="range" min={1} max={Math.max(1, m.maxLeverageBps / BPS)} step={0.5} value={lev} onChange={(e) => setLev(Number(e.target.value))} />
      </label>
      <dl className="sum">
        <dt>Position</dt><dd>{(size / 1e6).toLocaleString(undefined, { maximumFractionDigits: 0 })} shares @ {pct(m.price, 2)}</dd>
        <dt>Notional</dt><dd>${usd(notional(size, m.price))}</dd>
        <dt>Liquidation odds</dt><dd>{size ? pct(liq, 1) : "—"}</dd>
        <dt>Worst case</dt><dd>lose ${usd(c)} (your collateral)</dd>
        <dt>Fee</dt><dd>${usd(feeAmt)} ({m.feeBps / 100}%)</dd>
      </dl>
      <div className="scen">
        <div>If odds move <b>{side === SIDE_LONG ? "+10pt" : "−10pt"}</b><span className="up">+${usd(up10)}</span></div>
        <div>If odds move <b>{side === SIDE_LONG ? "−5pt" : "+5pt"}</b><span className="dn">−${usd(Math.min(c, size * 0.05))}</span></div>
      </div>
      <button className="go" disabled={disabled} onClick={open}>{reason || `Open ${side === SIDE_LONG ? "long" : "short"} · ${L.toFixed(1)}×`}</button>
      <p className="mut small">Margin is charged on worst-case loss (odds → 0% or 100%), so a {L.toFixed(1)}× position needs ${usd(c)} for ${usd(maxLoss(side, size, m.price))} of max loss.</p>
    </div>
  );
}

function LpPanel({ m, lps, run, connected }: any) {
  const [amt, setAmt] = useState("500");
  const mine = lps.find((l: any) => l.market.id === m.id);
  const share = mine && m.lpShares ? mine.shares / m.lpShares : 0;
  return (
    <div className="tk">
      <p className="small">LPs are the counterparty to net trader skew. They earn trading fees, skew funding and liquidation remainders, and are protected by the margin model (worst-case loss), the 1× taper, the circuit breaker and a skew cap of {m.skewCapBps / 100}% of pool value.</p>
      <dl className="sum">
        <dt>Pool value</dt><dd>${usd(m.poolValue)}</dd>
        <dt>Fees earned</dt><dd>${usd(m.feesCollected)}</dd>
        <dt>Your share</dt><dd>{(share * 100).toFixed(3)}% · ${usd(share * m.poolValue)}</dd>
      </dl>
      <label>Deposit (tUSDC)<input value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
      <button className="go" disabled={!connected || m.status === 1} onClick={() => run("Depositing liquidity", async (p: any, ata: any) =>
        p.methods.lpDeposit(new BN(Math.round(Number(amt) * 1e6))).accounts({ market: m.pubkey, userUsdc: ata, owner: p.provider.publicKey }))}>Deposit</button>
      {mine && <button className="ghost wide" onClick={() => run("Withdrawing liquidity", async (p: any, ata: any) =>
        p.methods.lpWithdraw(new BN(mine.shares)).accounts({ market: m.pubkey, userUsdc: ata, owner: p.provider.publicKey }))}>Withdraw all</button>}
    </div>
  );
}

function Positions({ positions, lps, run, publicKey }: any) {
  if (!publicKey) return <div className="card"><div className="h">Your positions</div><p className="mut">Connect a devnet wallet (Solflare, Phantom, Backpack) to trade. Then tap “+ test USDC”.</p></div>;
  return (
    <div className="card">
      <div className="h">Your positions</div>
      {!positions.length && <p className="mut">No open positions.</p>}
      {positions.length > 0 && (
        <table className="pos">
          <thead><tr><th>Market</th><th>Side</th><th>Size</th><th>Entry → now</th><th>PnL</th><th>Liq.</th><th></th></tr></thead>
          <tbody>
            {positions.map((p: any) => (
              <tr key={p.pubkey.toBase58()} className={p.liquidatable ? "danger" : ""}>
                <td className="q">{p.market.question}</td>
                <td className={p.side === SIDE_LONG ? "up" : "dn"}>{p.side === SIDE_LONG ? "UP" : "DOWN"}</td>
                <td>{(p.size / 1e6).toFixed(0)}</td>
                <td>{pct(p.entry)} → {pct(p.market.price)}</td>
                <td className={p.pnl - p.funding >= 0 ? "up" : "dn"}>{p.pnl - p.funding >= 0 ? "+" : "−"}${usd(Math.abs(p.pnl - p.funding))}</td>
                <td>{p.market.status === 1 ? "—" : pct(p.liqPrice)}</td>
                <td className="acts">
                  <button className="ghost" onClick={() => run(p.market.status === 1 ? "Settling" : "Closing", async (pr: any, ata: any) =>
                    pr.methods.closePosition(new BN(p.size)).accounts({ market: p.market.pubkey, position: p.pubkey, userUsdc: ata, owner: pr.provider.publicKey }))}>{p.market.status === 1 ? "Settle" : "Close"}</button>
                  {p.market.status === 0 && <button className="ghost" onClick={() => run("Adding 10 tUSDC margin", async (pr: any, ata: any) =>
                    pr.methods.addCollateral(new BN(10_000_000)).accounts({ market: p.market.pubkey, position: p.pubkey, userUsdc: ata, owner: pr.provider.publicKey }))}>+$10</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function ActivityFeed({ items, markets }: any) {
  const byKey = new Map(markets.map((m: MarketRow) => [m.pubkey.toBase58(), m]));
  return (
    <div className="card">
      <div className="h">On-chain activity</div>
      {!items.length && <p className="mut">No trades yet.</p>}
      <ul className="feed">
        {items.slice(0, 14).map((a: any, i: number) => {
          const m: any = byKey.get(a.data.market?.toBase58?.());
          const q = m ? m.question.replace(/\?$/, "").slice(0, 44) : "market";
          let txt = "";
          if (a.name === "tradeEvent") {
            const kind = ["opened", "closed", "liquidated"][a.data.kind];
            txt = `${short(a.data.owner.toBase58())} ${kind} ${a.data.side === 0 ? "UP" : "DOWN"} ${(Number(a.data.size) / 1e6).toFixed(0)} @ ${pct(Number(a.data.price))}${a.data.kind > 0 ? ` · pnl ${Number(a.data.pnl) >= 0 ? "+" : "−"}$${usd(Math.abs(Number(a.data.pnl)))}` : ""}`;
          } else if (a.name === "circuitBreaker") txt = `⚡ circuit breaker: ${pct(Number(a.data.from))} → ${pct(Number(a.data.to))}`;
          else txt = `market resolved ${Number(a.data.finalPrice) === PPM ? "YES" : "NO"}`;
          return <li key={a.sig + i}><a href={`https://explorer.solana.com/tx/${a.sig}?cluster=devnet`} target="_blank">{new Date(a.ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}</a><span>{txt}</span><em>{q}</em></li>;
        })}
      </ul>
    </div>
  );
}

function HowItWorks() {
  return (
    <div className="how">
      <div className="h">Why this is safe to lever</div>
      <ol>
        <li><b>Bounded prices, bounded margin.</b> Odds live in [0, 1], so every position has a known worst case. Margin is charged on that, not on notional.</li>
        <li><b>Leverage decays into resolution.</b> The cap falls linearly to 1× in the final week; at 1× a position is fully funded and cannot create bad debt when the outcome lands.</li>
        <li><b>News halts new risk.</b> A jump past the threshold in one oracle update trips a circuit breaker; only closes and liquidations run.</li>
        <li><b>Skew pays the pool.</b> Only the crowded side pays funding, straight to LPs who carry the imbalance.</li>
      </ol>
    </div>
  );
}

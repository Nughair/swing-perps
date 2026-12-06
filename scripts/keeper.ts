// Swing keeper: mirrors Polymarket odds on-chain, resolves finished markets, liquidates unhealthy positions.
// Usage: RPC_URL=... KEEPER_KEYPAIR=... tsx scripts/keeper.ts [--once]
import { PublicKey } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount } from "@solana/spl-token";
import { loadKp, providerFor, getProgram, pda, P } from "./common";
import { fetchPm } from "./polymarket";
import { marketView, positionView } from "../sdk/swing";

const keeper = loadKp(process.env.KEEPER_KEYPAIR || "~/solperps-keys/keeper.json");
const INTERVAL = Number(process.env.KEEPER_INTERVAL || 30) * 1000;
const MIN_MOVE = Number(process.env.MIN_MOVE_PPM || 2000); // push if moved >= 0.2pt
const HEARTBEAT = Number(process.env.HEARTBEAT_SECS || 600); // or if older than this
const once = process.argv.includes("--once");
const ts = () => new Date().toISOString().slice(11, 19);

async function tick(program: ReturnType<typeof getProgram>, liqAta: PublicKey) {
  const cfg = await program.account.config.fetch(pda.config());
  const now = Math.floor(Date.now() / 1000);
  for (let i = 0; i < Number(cfg.marketCount); i++) {
    const market = pda.market(i);
    try {
      const m = marketView(await program.account.market.fetch(market));
      if (m.status !== 0) continue;
      if (!m.source.startsWith("will") && !m.source.includes("-")) continue;
      const pm = await fetchPm(m.source);
      if (pm.resolvedYes !== null) {
        await program.methods.resolveMarket(P(pm.resolvedYes ? 1 : 0)).accounts({ market, keeper: keeper.publicKey } as any).rpc();
        console.log(ts(), `#${i} RESOLVED ${pm.resolvedYes ? "YES" : "NO"}`);
        continue;
      }
      const target = Math.round(Math.min(0.999, Math.max(0.001, pm.price)) * 1e6);
      if (Math.abs(target - m.price) >= MIN_MOVE || now - m.priceTs >= HEARTBEAT) {
        await program.methods.pushPrice(P(target / 1e6)).accounts({ market, keeper: keeper.publicKey } as any).rpc();
        console.log(ts(), `#${i} odds ${(m.price / 1e4).toFixed(2)}% -> ${(target / 1e4).toFixed(2)}%`);
      }
    } catch (e: any) {
      console.log(ts(), `#${i} price error:`, e.message?.slice(0, 160));
    }
  }
  // liquidation sweep
  const positions = await program.account.position.all();
  const cache = new Map<string, any>();
  for (const { publicKey, account } of positions) {
    if (Number(account.size) === 0) continue;
    const mk = (account.market as PublicKey).toBase58();
    if (!cache.has(mk)) cache.set(mk, marketView(await program.account.market.fetch(account.market)));
    const m = cache.get(mk);
    const v = positionView(account, m);
    if (v.liquidatable && now - m.priceTs <= m.maxStaleness) {
      try {
        await program.methods.liquidate().accounts({ market: account.market, position: publicKey, liquidatorUsdc: liqAta, liquidator: keeper.publicKey } as any).rpc();
        console.log(ts(), `LIQUIDATED ${publicKey.toBase58().slice(0, 8)} equity ${(v.equity / 1e6).toFixed(2)}`);
      } catch (e: any) { console.log(ts(), "liq error", e.message?.slice(0, 120)); }
    }
  }
}

async function main() {
  const prov = providerFor(keeper);
  const program = getProgram(prov);
  const cfg = await program.account.config.fetch(pda.config());
  const liqAta = (await getOrCreateAssociatedTokenAccount(prov.connection, keeper, cfg.usdcMint, keeper.publicKey)).address;
  console.log(ts(), "keeper", keeper.publicKey.toBase58(), "markets", Number(cfg.marketCount));
  do {
    try { await tick(program, liqAta); } catch (e: any) { console.log(ts(), "tick error", e.message); }
    if (!once) await new Promise((r) => setTimeout(r, INTERVAL));
  } while (!once);
}
main();

// Seeds visible activity with a few clearly-labelled demo traders (test USDC only).
// Each round: random trader opens/closes a modest position on a random market, sized by risk rules.
import fs from "node:fs";
import os from "node:os";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount } from "@solana/spl-token";
import { loadKp, providerFor, getProgram, pda, fund, BN } from "./common";
import { marketView, leverageCapBps, SIDE_LONG, SIDE_SHORT, PPM, BPS } from "../sdk/swing";

const admin = loadKp(process.env.ADMIN_KEYPAIR || "~/solperps-keys/deployer.json");
const N = Number(process.env.TRADERS || 4);
const ROUNDS = Number(process.env.ROUNDS || 1e9);
const SLEEP = Number(process.env.SLEEP_SECS || 600) * 1000;
const dir = `${os.homedir()}/solperps-keys/traders`;
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const traders = Array.from({ length: N }, (_, i) => {
  const f = `${dir}/t${i}.json`;
  if (!fs.existsSync(f)) fs.writeFileSync(f, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  return loadKp(f);
});
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

async function main() {
  const adminProv = providerFor(admin);
  const conn = adminProv.connection;
  const cfg = await getProgram(adminProv).account.config.fetch(pda.config());
  for (const t of traders) {
    if ((await conn.getBalance(t.publicKey)) < 0.02 * LAMPORTS_PER_SOL) await fund(conn, admin, t.publicKey, 0.04);
  }
  for (let r = 0; r < ROUNDS; r++) {
    const t = traders[Math.floor(Math.random() * traders.length)];
    const prog = getProgram(providerFor(t));
    try {
      const ata = (await getOrCreateAssociatedTokenAccount(conn, t, cfg.usdcMint, t.publicKey)).address;
      const bal = Number((await conn.getTokenAccountBalance(ata)).value.amount);
      if (bal < 300e6) await prog.methods.faucet(new BN(2000e6)).accounts({ usdcMint: cfg.usdcMint, userUsdc: ata, user: t.publicKey } as any).rpc();
      const count = Number(cfg.marketCount);
      const id = Math.floor(Math.random() * count);
      const market = pda.market(id);
      const m = marketView(await prog.account.market.fetch(market));
      const now = Math.floor(Date.now() / 1000);
      if (m.status !== 0 || now - m.priceTs > m.maxStaleness) continue;
      // close an existing position sometimes
      let closed = false;
      for (const side of [SIDE_LONG, SIDE_SHORT]) {
        const pos = await prog.account.position.fetchNullable(pda.position(market, t.publicKey, side));
        if (pos && Number(pos.size) > 0 && Math.random() < 0.45) {
          await prog.methods.closePosition(pos.size).accounts({ market, position: pda.position(market, t.publicKey, side), userUsdc: ata, owner: t.publicKey } as any).rpc();
          console.log(new Date().toISOString(), t.publicKey.toBase58().slice(0, 6), "closed", side, "on #" + id);
          closed = true; break;
        }
      }
      if (closed) { await new Promise((r) => setTimeout(r, SLEEP * rnd(0.5, 1.5))); continue; }
      const lev = leverageCapBps(now, m.resolveTs, m.taperSecs, m.lockSecs, m.maxLeverageBps) / BPS;
      if (lev === 0 || now < m.haltedUntil) continue;
      const side = Math.random() < 0.5 ? SIDE_LONG : SIDE_SHORT;
      const existing = await prog.account.position.fetchNullable(pda.position(market, t.publicKey, 1 - side));
      if (existing && Number(existing.size) > 0) continue;
      const L = Math.max(1, Math.min(lev, rnd(1, lev)));
      const coll = Math.round(rnd(20, 150)) * 1e6;
      const per = (side === SIDE_LONG ? m.price : PPM - m.price) / PPM;
      const size = Math.floor((coll * L) / per * 0.98);
      await prog.methods.openPosition(side, new BN(size), new BN(coll)).accounts({ market, position: pda.position(market, t.publicKey, side), userUsdc: ata, owner: t.publicKey } as any).rpc();
      console.log(new Date().toISOString(), t.publicKey.toBase58().slice(0, 6), side ? "SHORT" : "LONG", (size / 1e6).toFixed(0), "@", (m.price / 1e4).toFixed(1) + "%", L.toFixed(1) + "x", "#" + id);
    } catch (e: any) { console.log("round error", e.message?.slice(0, 140)); }
    await new Promise((r) => setTimeout(r, SLEEP * rnd(0.5, 1.5)));
  }
}
main();

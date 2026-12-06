// Deploy-time setup on devnet: config + test USDC + markets mirrored from Polymarket + seed LP.
import fs from "node:fs";
import { PublicKey } from "@solana/web3.js";
import { loadKp, providerFor, bootstrapConfig, createMarket, getProgram, pda, USDC, getOrCreateAssociatedTokenAccount } from "./common";
import { fetchPm } from "./polymarket";

const admin = loadKp(process.env.ADMIN_KEYPAIR || "~/solperps-keys/deployer.json");
const keeper = loadKp(process.env.KEEPER_KEYPAIR || "~/solperps-keys/keeper.json");
const SEED_LP = Number(process.env.SEED_LP || 50_000);

async function main() {
  const prov = providerFor(admin);
  const { mint, program } = await bootstrapConfig(prov, admin, keeper.publicKey);
  console.log("config", pda.config().toBase58(), "usdc mint", mint.toBase58());
  const cfg = await program.account.config.fetch(pda.config());
  const existing = new Set<string>();
  for (let i = 0; i < Number(cfg.marketCount); i++) existing.add((await program.account.market.fetch(pda.market(i))).source);
  const adminAta = (await getOrCreateAssociatedTokenAccount(prov.connection, admin, mint, admin.publicKey)).address;
  const list = JSON.parse(fs.readFileSync(new URL("./markets.json", import.meta.url), "utf8"));
  for (const spec of list) {
    if (existing.has(spec.slug)) { console.log("exists", spec.slug); continue; }
    const pm = await fetchPm(spec.slug);
    const resolveTs = Math.floor(new Date(pm.endDate).getTime() / 1000);
    const price = Math.min(0.99, Math.max(0.01, pm.price));
    const { id, market } = await createMarket(prov, admin, mint, {
      question: spec.question, source: spec.slug, resolveTs,
      taperSecs: 7 * 86400, lockSecs: 6 * 3600, maxLeverage: spec.maxLeverage, mmBps: 1000, feeBps: 30, liqFeeBps: 100,
      fundingK: 2000, maxStaleness: 1800, jumpBps: 1200, haltSecs: 300, skewCapBps: 5000, initialPrice: price,
    });
    console.log("market", id, market.toBase58(), spec.question, (price * 100).toFixed(1) + "%");
    let left = SEED_LP;
    while (left > 0) {
      const amt = Math.min(left, 10_000);
      await program.methods.faucet(USDC(amt)).accounts({ usdcMint: mint, userUsdc: adminAta, user: admin.publicKey } as any).rpc();
      await program.methods.lpDeposit(USDC(amt)).accounts({ market, userUsdc: adminAta, owner: admin.publicKey } as any).rpc();
      left -= amt;
    }
  }
  const out = { programId: program.programId.toBase58(), usdcMint: mint.toBase58(), config: pda.config().toBase58(), cluster: prov.connection.rpcEndpoint };
  fs.writeFileSync(new URL("../web/src/deployment.json", import.meta.url), JSON.stringify(out, null, 2));
  console.log(out);
}
main().catch((e) => { console.error(e); process.exit(1); });

// End-to-end scenario on a local validator (or devnet with RPC_URL + funded ADMIN_KEYPAIR).
import assert from "node:assert/strict";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { getAccount } from "@solana/spl-token";
import {
  RPC, loadKp, providerFor, fund, bootstrapConfig, createMarket, getProgram, pda, USDC, P, fmt,
  getOrCreateAssociatedTokenAccount,
} from "./common";
import { marketView, positionView, poolValue, SIDE_LONG, SIDE_SHORT } from "../sdk/swing";

const admin = loadKp(process.env.ADMIN_KEYPAIR || "~/solperps-keys/deployer.json");
const log = (...a: any[]) => console.log("•", ...a);

async function main() {
  const prov = providerFor(admin);
  const conn = prov.connection;
  if (RPC.includes("127.0.0.1")) {
    const sig = await conn.requestAirdrop(admin.publicKey, 100 * LAMPORTS_PER_SOL);
    await conn.confirmTransaction(sig, "confirmed");
  }
  const { mint } = await bootstrapConfig(prov, admin, admin.publicKey);
  const now = Math.floor(Date.now() / 1000);
  const { market } = await createMarket(prov, admin, mint, {
    question: "E2E: Will the test pass?", source: "local", resolveTs: now + 3600 * 24 * 30, taperSecs: 3600 * 72,
    lockSecs: 3600, maxLeverage: 5, mmBps: 1000, feeBps: 30, liqFeeBps: 100, fundingK: 2000,
    maxStaleness: 600, jumpBps: 1500, haltSecs: 2, skewCapBps: 5000, initialPrice: 0.4,
  });
  log("market", market.toBase58());

  // users
  const [lpU, alice, bob, liq] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  for (const u of [lpU, alice, bob, liq]) await fund(conn, admin, u.publicKey, 0.05);
  const progs: Record<string, ReturnType<typeof getProgram>> = {};
  const atas: Record<string, PublicKey> = {};
  for (const [name, u] of Object.entries({ lpU, alice, bob, liq })) {
    const p = getProgram(providerFor(u));
    progs[name] = p;
    atas[name] = (await getOrCreateAssociatedTokenAccount(conn, admin, mint, u.publicKey)).address;
    await p.methods.faucet(USDC(5000)).accounts({ usdcMint: mint, userUsdc: atas[name], user: u.publicKey } as any).rpc();
  }
  const adminProg = getProgram(prov);
  const mv = async () => marketView(await adminProg.account.market.fetch(market));
  const bal = async (a: PublicKey) => Number((await getAccount(conn, a)).amount);

  // LP deposits 4000
  await progs.lpU.methods.lpDeposit(USDC(4000)).accounts({ market, userUsdc: atas.lpU, owner: lpU.publicKey } as any).rpc();
  log("LP deposited 4000, pool value", fmt(poolValue(await mv())));

  // Alice: long 1000 shares at 40c with 5x on max loss => margin 400/5 = 80
  await progs.alice.methods.openPosition(SIDE_LONG, USDC(1000), USDC(80)).accounts({ market, position: pda.position(market, alice.publicKey, SIDE_LONG), userUsdc: atas.alice, owner: alice.publicKey } as any).rpc();
  // Too much leverage must fail
  await assert.rejects(
    progs.bob.methods.openPosition(SIDE_SHORT, USDC(1000), USDC(50)).accounts({ market, position: pda.position(market, bob.publicKey, SIDE_SHORT), userUsdc: atas.bob, owner: bob.publicKey } as any).rpc(),
    /InsufficientMargin/);
  // Bob: short 500 shares, max loss 0.6*500=300, 3x => 100
  await progs.bob.methods.openPosition(SIDE_SHORT, USDC(500), USDC(100)).accounts({ market, position: pda.position(market, bob.publicKey, SIDE_SHORT), userUsdc: atas.bob, owner: bob.publicKey } as any).rpc();
  let m = await mv();
  log("OI long", fmt(m.oiLong), "short", fmt(m.oiShort), "fees", fmt(m.feesCollected));

  // odds drift up 40 -> 48 (no breaker: 8% < 15%)
  await adminProg.methods.pushPrice(P(0.48)).accounts({ market, keeper: admin.publicKey } as any).rpc();
  m = await mv();
  const a = positionView(await adminProg.account.position.fetch(pda.position(market, alice.publicKey, SIDE_LONG)), m);
  log("alice pnl", fmt(a.pnl), "equity", fmt(a.equity), "liq@", (a.liqPrice / 1e4).toFixed(1) + "%");
  assert.ok(a.pnl > 79e6 && a.pnl <= 80e6);

  // Alice takes half profit
  const before = await bal(atas.alice);
  await progs.alice.methods.closePosition(USDC(500)).accounts({ market, position: pda.position(market, alice.publicKey, SIDE_LONG), userUsdc: atas.alice, owner: alice.publicKey } as any).rpc();
  log("alice closed half, received", fmt((await bal(atas.alice)) - before));

  // News: odds jump 48 -> 70 => circuit breaker trips; new opens rejected
  await adminProg.methods.pushPrice(P(0.70)).accounts({ market, keeper: admin.publicKey } as any).rpc();
  await assert.rejects(
    progs.liq.methods.openPosition(SIDE_LONG, USDC(10), USDC(10)).accounts({ market, position: pda.position(market, liq.publicKey, SIDE_LONG), userUsdc: atas.liq, owner: liq.publicKey } as any).rpc(),
    /CircuitBreaker/);
  log("circuit breaker tripped on 22pt jump ✓");

  // Bob short from 40c is now underwater: 500*(0.70-0.40)=150 loss > 100 collateral -> liquidatable
  m = await mv();
  const b = positionView(await adminProg.account.position.fetch(pda.position(market, bob.publicKey, SIDE_SHORT)), m);
  log("bob equity", fmt(b.equity), "liquidatable", b.liquidatable);
  assert.ok(b.liquidatable);
  // healthy alice cannot be liquidated
  await assert.rejects(
    progs.liq.methods.liquidate().accounts({ market, position: pda.position(market, alice.publicKey, SIDE_LONG), liquidatorUsdc: atas.liq, liquidator: liq.publicKey } as any).rpc(),
    /NotLiquidatable/);
  await progs.liq.methods.liquidate().accounts({ market, position: pda.position(market, bob.publicKey, SIDE_SHORT), liquidatorUsdc: atas.liq, liquidator: liq.publicKey } as any).rpc();
  log("bob liquidated ✓");

  // Event resolves YES early
  await adminProg.methods.resolveMarket(P(1)).accounts({ market, keeper: admin.publicKey } as any).rpc();
  await assert.rejects(
    progs.liq.methods.openPosition(SIDE_LONG, USDC(10), USDC(10)).accounts({ market, position: pda.position(market, liq.publicKey, SIDE_LONG), userUsdc: atas.liq, owner: liq.publicKey } as any).rpc(),
    /MarketSettled/);
  const b2 = await bal(atas.alice);
  await progs.alice.methods.closePosition(USDC(500)).accounts({ market, position: pda.position(market, alice.publicKey, SIDE_LONG), userUsdc: atas.alice, owner: alice.publicKey } as any).rpc();
  log("alice settled remaining 500 @ $1, received", fmt((await bal(atas.alice)) - b2));

  // LP exits fully
  const lpBefore = await bal(atas.lpU);
  const lpAcc = await adminProg.account.lpPosition.fetch(pda.lp(market, lpU.publicKey));
  await progs.lpU.methods.lpWithdraw(lpAcc.shares).accounts({ market, userUsdc: atas.lpU, owner: lpU.publicKey } as any).rpc();
  m = await mv();
  const vaultLeft = await bal(m.vault);
  log("LP withdrew", fmt((await bal(atas.lpU)) - lpBefore), "| vault dust", vaultLeft, "| trades", m.trades, "liqs", m.liquidations);
  assert.equal(m.totalCollateral, 0);
  assert.ok(vaultLeft <= 10, "vault fully accounted");
  console.log("\nE2E PASSED ✅");
}
main().catch((e) => { console.error(e); process.exit(1); });

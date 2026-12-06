import fs from "node:fs";
import os from "node:os";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { Connection, Keypair, PublicKey, Transaction, SystemProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  createMint, getOrCreateAssociatedTokenAccount, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID,
  setAuthority, AuthorityType,
} from "@solana/spl-token";
import { getProgram, pda, PROGRAM_ID, BN } from "../sdk/swing";

export const RPC = process.env.RPC_URL || "http://127.0.0.1:8899";
export function loadKp(path: string) {
  const p = path.replace(/^~/, os.homedir());
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
}
export function providerFor(kp: Keypair, rpc = RPC) {
  const conn = new Connection(rpc, "confirmed");
  return new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
}
export async function fund(conn: Connection, from: Keypair, to: PublicKey, sol: number) {
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports: Math.round(sol * LAMPORTS_PER_SOL) }));
  return await (await import("@solana/web3.js")).sendAndConfirmTransaction(conn, tx, [from]);
}
export { getProgram, pda, PROGRAM_ID, BN, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, createMint, getOrCreateAssociatedTokenAccount, setAuthority, AuthorityType };

export const USDC = (x: number) => new BN(Math.round(x * 1e6));
export const P = (prob: number) => new BN(Math.round(prob * 1e6));
export const fmt = (base: number) => (base / 1e6).toFixed(2);

/** Creates the 6-dec test USDC mint, hands its authority to the faucet PDA, inits config. */
export async function bootstrapConfig(provider: AnchorProvider, admin: Keypair, keeper: PublicKey) {
  const program = getProgram(provider);
  const conn = provider.connection;
  const cfg = pda.config();
  const existing = await program.account.config.fetchNullable(cfg);
  if (existing) return { mint: existing.usdcMint as PublicKey, program };
  const mint = await createMint(conn, admin, admin.publicKey, null, 6);
  await setAuthority(conn, admin, mint, admin, AuthorityType.MintTokens, pda.faucet());
  await program.methods.initConfig(keeper, true).accounts({ usdcMint: mint, admin: admin.publicKey } as any).rpc();
  return { mint, program };
}

export interface MarketParams {
  question: string; source: string; resolveTs: number; taperSecs: number; lockSecs: number;
  maxLeverage: number; mmBps: number; feeBps: number; liqFeeBps: number; fundingK: number;
  maxStaleness: number; jumpBps: number; haltSecs: number; skewCapBps: number; initialPrice: number;
}
export async function createMarket(provider: AnchorProvider, admin: Keypair, mint: PublicKey, mp: MarketParams) {
  const program = getProgram(provider);
  const cfg = await program.account.config.fetch(pda.config());
  const id = Number(cfg.marketCount.toString());
  const market = pda.market(id);
  await program.methods.createMarket({
    question: mp.question, source: mp.source, resolveTs: new BN(mp.resolveTs), taperSecs: new BN(mp.taperSecs),
    lockSecs: new BN(mp.lockSecs), maxLeverageBps: new BN(Math.round(mp.maxLeverage * 10_000)), mmBps: new BN(mp.mmBps),
    feeBps: new BN(mp.feeBps), liqFeeBps: new BN(mp.liqFeeBps), fundingK: new BN(mp.fundingK),
    maxStaleness: new BN(mp.maxStaleness), jumpBps: new BN(mp.jumpBps), haltSecs: new BN(mp.haltSecs),
    skewCapBps: new BN(mp.skewCapBps), initialPrice: P(mp.initialPrice),
  } as any).accounts({ market, usdcMint: mint, admin: admin.publicKey } as any).rpc();
  return { id, market };
}

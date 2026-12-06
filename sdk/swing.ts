// Swing TypeScript SDK — shared by scripts, keeper and web app.
import { Program, AnchorProvider, BN } from "@anchor-lang/core";
import { PublicKey, Connection, SystemProgram } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import idl from "./swing.idl.json";
import type { Swing } from "./swing.types";

export type { Swing };
export const IDL = idl as any;
export const PROGRAM_ID = new PublicKey((idl as any).address);
export const PPM = 1_000_000;
export const BPS = 10_000;
export const SIDE_LONG = 0;
export const SIDE_SHORT = 1;

const enc = (s: string) => new TextEncoder().encode(s);
const u64le = (n: number | bigint) => {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, BigInt(n), true);
  return b;
};

export const pda = {
  config: (pid = PROGRAM_ID) => PublicKey.findProgramAddressSync([enc("config")], pid)[0],
  faucet: (pid = PROGRAM_ID) => PublicKey.findProgramAddressSync([enc("faucet")], pid)[0],
  market: (id: number | bigint, pid = PROGRAM_ID) =>
    PublicKey.findProgramAddressSync([enc("market"), u64le(id)], pid)[0],
  vault: (market: PublicKey, pid = PROGRAM_ID) =>
    PublicKey.findProgramAddressSync([enc("vault"), market.toBytes()], pid)[0],
  position: (market: PublicKey, owner: PublicKey, side: number, pid = PROGRAM_ID) =>
    PublicKey.findProgramAddressSync([enc("position"), market.toBytes(), owner.toBytes(), Uint8Array.of(side)], pid)[0],
  lp: (market: PublicKey, owner: PublicKey, pid = PROGRAM_ID) =>
    PublicKey.findProgramAddressSync([enc("lp"), market.toBytes(), owner.toBytes()], pid)[0],
};

export function getProgram(provider: AnchorProvider): Program<Swing> {
  return new Program<Swing>(IDL, provider);
}

// ---------------------------------------------------------------- math mirror
export const maxLoss = (side: number, size: number, price: number) =>
  (size * (side === SIDE_LONG ? price : PPM - price)) / PPM;
export const notional = (size: number, price: number) => (size * price) / PPM;
export const pnl = (side: number, size: number, entry: number, price: number) => {
  const raw = (size * (price - entry)) / PPM;
  return side === SIDE_LONG ? raw : -raw;
};
export function leverageCapBps(now: number, resolveTs: number, taperSecs: number, lockSecs: number, maxLevBps: number) {
  const lockStart = resolveTs - lockSecs;
  if (now >= lockStart) return 0;
  const taperStart = lockStart - taperSecs;
  if (now <= taperStart || taperSecs <= 0) return maxLevBps;
  return BPS + Math.floor(((maxLevBps - BPS) * (lockStart - now)) / taperSecs);
}
export const initialMargin = (side: number, size: number, price: number, levBps: number) =>
  levBps === 0 ? Infinity : Math.ceil((maxLoss(side, size, price) * BPS) / levBps);
export function liquidationPrice(side: number, size: number, entry: number, collateral: number, mmBps: number) {
  if (!size) return 0;
  const s = size / PPM, e = entry / PPM, c = collateral / PPM, m = mmBps / BPS;
  const p = side === SIDE_LONG ? (s * e - c) / (s * (1 - m)) : (c + s * e - m * s) / (s * (1 - m));
  return Math.round(Math.min(1, Math.max(0, p)) * PPM);
}
export const FUNDING_SCALE = 1_000_000_000_000n;
export function fundingOwed(size: bigint, indexNow: bigint, snapshot: bigint) {
  const d = indexNow > snapshot ? indexNow - snapshot : 0n;
  return (size * d) / FUNDING_SCALE;
}

export function marketView(m: any) {
  const n = (x: any) => (typeof x === "number" ? x : Number(x.toString()));
  return {
    id: n(m.id),
    question: m.question as string,
    source: m.source as string,
    resolveTs: n(m.resolveTs),
    taperSecs: n(m.taperSecs),
    lockSecs: n(m.lockSecs),
    maxLeverageBps: n(m.maxLeverageBps),
    mmBps: n(m.mmBps),
    feeBps: n(m.feeBps),
    liqFeeBps: n(m.liqFeeBps),
    maxStaleness: n(m.maxStaleness),
    jumpBps: n(m.jumpBps),
    haltSecs: n(m.haltSecs),
    skewCapBps: n(m.skewCapBps),
    price: n(m.price),
    priceTs: n(m.priceTs),
    haltedUntil: n(m.haltedUntil),
    status: m.status as number,
    oiLong: n(m.oiLong),
    oiShort: n(m.oiShort),
    longCost: n(m.longCost),
    shortCost: n(m.shortCost),
    fundingIndexLong: BigInt(m.fundingIndexLong.toString()),
    fundingIndexShort: BigInt(m.fundingIndexShort.toString()),
    poolBalance: n(m.poolBalance),
    lpShares: n(m.lpShares),
    totalCollateral: n(m.totalCollateral),
    feesCollected: n(m.feesCollected),
    volume: n(m.volume),
    trades: n(m.trades),
    liquidations: n(m.liquidations),
    vault: m.vault as PublicKey,
  };
}
export type MarketView = ReturnType<typeof marketView>;

export function poolValue(m: MarketView) {
  const longVal = (m.oiLong * m.price) / PPM, shortVal = (m.oiShort * m.price) / PPM;
  const unreal = longVal - m.longCost + (m.shortCost - shortVal);
  return m.poolBalance - unreal;
}

export function positionView(p: any, m: MarketView) {
  const n = (x: any) => Number(x.toString());
  const side = p.side as number, size = n(p.size), entry = n(p.entryPrice), coll = n(p.collateral);
  const idx = side === SIDE_LONG ? m.fundingIndexLong : m.fundingIndexShort;
  const owed = Number(fundingOwed(BigInt(p.size.toString()), idx, BigInt(p.fundingSnapshot.toString())));
  const u = pnl(side, size, entry, m.price);
  const eq = coll + u - owed;
  const mm = (maxLoss(side, size, m.price) * m.mmBps) / BPS;
  return {
    owner: p.owner as PublicKey, side, size, entry, collateral: coll, pnl: u, funding: owed, equity: eq,
    liqPrice: liquidationPrice(side, size, entry, coll - owed, m.mmBps),
    liquidatable: m.status === 0 && (eq < mm || eq <= 0),
    effLeverage: coll > 0 ? maxLoss(side, size, m.price) / Math.max(eq, 1) : 0,
    realizedPnl: n(p.realizedPnl),
  };
}

export const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);
export { BN, TOKEN_PROGRAM_ID, SystemProgram, Connection };

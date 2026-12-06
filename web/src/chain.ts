import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { Connection, PublicKey, Keypair, Transaction } from "@solana/web3.js";
import { AnchorProvider, EventParser, BN } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { getProgram, pda, marketView, positionView, poolValue, type MarketView } from "@sdk/swing";
import deployment from "./deployment.json";

export const RPC = (import.meta as any).env?.VITE_RPC || (deployment.cluster.includes("127.0.0.1") ? deployment.cluster : "https://api.devnet.solana.com");
export const CLUSTER_LABEL = RPC.includes("devnet") ? "devnet" : RPC.includes("127.0.0.1") ? "localnet" : "custom";
export const connection = new Connection(RPC, "confirmed");
export const USDC_MINT = new PublicKey(deployment.usdcMint);

const readOnlyWallet = {
  publicKey: Keypair.generate().publicKey,
  signTransaction: async (t: any) => t,
  signAllTransactions: async (t: any) => t,
};
export const readProgram = getProgram(new AnchorProvider(connection, readOnlyWallet as any, { commitment: "confirmed" }));

export interface PmInfo { price: number; tokenId: string; history: { t: number; p: number }[]; url: string; volume: number; change24h: number }

async function fetchPm(slug: string): Promise<PmInfo | null> {
  try {
    const [m] = await (await fetch(`https://gamma-api.polymarket.com/markets?slug=${slug}`)).json();
    if (!m) return null;
    const tokenId = JSON.parse(m.clobTokenIds)[0];
    const bid = Number(m.bestBid), ask = Number(m.bestAsk);
    const price = bid > 0 && ask > 0 && ask - bid < 0.1 ? (bid + ask) / 2 : Number(JSON.parse(m.outcomePrices)[0]);
    let history: { t: number; p: number }[] = [];
    try {
      const h = await (await fetch(`https://clob.polymarket.com/prices-history?market=${tokenId}&interval=1w&fidelity=60`)).json();
      history = (h.history || []).map((x: any) => ({ t: x.t, p: x.p }));
    } catch {}
    const eventSlug = m.events?.[0]?.slug || slug;
    return { price, tokenId, history, url: `https://polymarket.com/event/${eventSlug}`, volume: Number(m.volume || 0), change24h: (() => {
      if (history.length < 2) return 0;
      const last = history[history.length - 1];
      const prev = [...history].reverse().find((x) => x.t <= last.t - 86400) || history[0];
      return last.p - prev.p;
    })() };
  } catch { return null; }
}

export interface MarketRow extends MarketView { pubkey: PublicKey; pm: PmInfo | null; poolValue: number }

export function useMarkets(refreshMs = 8000) {
  const [markets, setMarkets] = useState<MarketRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const pmCache = useRef(new Map<string, { at: number; v: PmInfo | null }>());
  const load = useCallback(async () => {
    try {
      const all = await readProgram.account.market.all();
      const rows: MarketRow[] = [];
      for (const { publicKey, account } of all) {
        const v = marketView(account);
        let c = pmCache.current.get(v.source);
        if (!c || Date.now() - c.at > 60_000) {
          c = { at: Date.now(), v: await fetchPm(v.source) };
          pmCache.current.set(v.source, c);
        }
        rows.push({ ...v, pubkey: publicKey, pm: c.v, poolValue: poolValue(v) });
      }
      rows.sort((a, b) => a.id - b.id);
      setMarkets(rows);
      setErr(null);
    } catch (e: any) { setErr(e.message); }
  }, []);
  useEffect(() => { load(); const t = setInterval(load, refreshMs); return () => clearInterval(t); }, [load, refreshMs]);
  return { markets, err, reload: load };
}

export function usePositions(owner: PublicKey | null, markets: MarketRow[], tick: number) {
  const [rows, setRows] = useState<any[]>([]);
  const [lps, setLps] = useState<any[]>([]);
  useEffect(() => {
    if (!owner || !markets.length) { setRows([]); setLps([]); return; }
    (async () => {
      const ps = await readProgram.account.position.all([{ memcmp: { offset: 8, bytes: owner.toBase58() } }]);
      const byKey = new Map(markets.map((m) => [m.pubkey.toBase58(), m]));
      setRows(ps.filter((p) => Number(p.account.size) > 0).map((p) => {
        const m = byKey.get((p.account.market as PublicKey).toBase58())!;
        return { pubkey: p.publicKey, market: m, ...positionView(p.account, m) };
      }).filter((r) => r.market));
      const l = await readProgram.account.lpPosition.all([{ memcmp: { offset: 8, bytes: owner.toBase58() } }]);
      setLps(l.map((x) => ({ market: byKey.get((x.account.market as PublicKey).toBase58()), shares: Number(x.account.shares) })).filter((x) => x.market && x.shares > 0));
    })().catch(() => {});
  }, [owner?.toBase58(), markets, tick]);
  return { positions: rows, lps };
}

export function useUsdcBalance(owner: PublicKey | null, tick: number) {
  const [bal, setBal] = useState<number | null>(null);
  useEffect(() => {
    if (!owner) { setBal(null); return; }
    const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
    connection.getTokenAccountBalance(ata).then((r) => setBal(Number(r.value.amount))).catch(() => setBal(0));
  }, [owner?.toBase58(), tick]);
  return bal;
}

export interface Activity { sig: string; ts: number; name: string; data: any }
export function useActivity(tick: number) {
  const [items, setItems] = useState<Activity[]>([]);
  useEffect(() => {
    (async () => {
      const sigs = await connection.getSignaturesForAddress(readProgram.programId, { limit: 40 });
      const txs = await connection.getTransactions(sigs.filter((s) => !s.err).map((s) => s.signature), { maxSupportedTransactionVersion: 0 });
      const parser = new EventParser(readProgram.programId, readProgram.coder);
      const out: Activity[] = [];
      txs.forEach((tx, i) => {
        const logs = tx?.meta?.logMessages; if (!logs) return;
        for (const ev of parser.parseLogs(logs)) {
          if (["tradeEvent", "circuitBreaker", "marketResolved"].includes(ev.name)) out.push({ sig: sigs[i].signature, ts: tx.blockTime || 0, name: ev.name, data: ev.data });
        }
      });
      setItems(out);
    })().catch(() => {});
  }, [tick]);
  return items;
}

export async function ensureAtaIx(owner: PublicKey) {
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  const info = await connection.getAccountInfo(ata);
  return { ata, ix: info ? null : createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, USDC_MINT) };
}

export { BN, pda, getProgram };

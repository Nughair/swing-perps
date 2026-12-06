export interface PmMarket { slug: string; question: string; endDate: string; price: number; closed: boolean; resolvedYes: boolean | null; tokenId: string; }
export async function fetchPm(slug: string): Promise<PmMarket> {
  const r = await fetch(`https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(slug)}`);
  const [m] = (await r.json()) as any[];
  if (!m) throw new Error("polymarket market not found: " + slug);
  const prices = JSON.parse(m.outcomePrices || "[]").map(Number);
  const bid = Number(m.bestBid), ask = Number(m.bestAsk);
  // midpoint of the book when it is tight, else last outcome price
  const mid = bid > 0 && ask > 0 && ask - bid < 0.1 ? (bid + ask) / 2 : prices[0];
  let resolvedYes: boolean | null = null;
  if (m.closed && (prices[0] === 1 || prices[0] === 0)) resolvedYes = prices[0] === 1;
  return { slug, question: m.question, endDate: m.endDate, price: mid, closed: !!m.closed, resolvedYes, tokenId: JSON.parse(m.clobTokenIds)[0] };
}

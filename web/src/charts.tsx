import { leverageCapBps, BPS, PPM } from "@sdk/swing";

export function Chart({ history, onchain, entries, liqs }: { history: { t: number; p: number }[]; onchain: number; entries: { p: number; side: number }[]; liqs: number[] }) {
  const W = 640, H = 220, pad = 28;
  const pts = history.length ? history : [{ t: Date.now() / 1000 - 3600, p: onchain / PPM }, { t: Date.now() / 1000, p: onchain / PPM }];
  const all = [...pts.map((x) => x.p), onchain / PPM, ...entries.map((e) => e.p / PPM)];
  let lo = Math.min(...all), hi = Math.max(...all);
  const span = Math.max(0.06, hi - lo);
  lo = Math.max(0, lo - span * 0.25); hi = Math.min(1, hi + span * 0.25);
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t || t0 + 1;
  const x = (t: number) => pad + ((t - t0) / Math.max(1, t1 - t0)) * (W - pad * 2);
  const y = (p: number) => H - pad - ((p - lo) / Math.max(1e-6, hi - lo)) * (H - pad * 2);
  const d = pts.map((q, i) => `${i ? "L" : "M"}${x(q.t).toFixed(1)},${y(q.p).toFixed(1)}`).join(" ");
  const ticks = [lo, (lo + hi) / 2, hi];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" preserveAspectRatio="none">
      {ticks.map((t, i) => (
        <g key={i}><line x1={pad} x2={W - pad} y1={y(t)} y2={y(t)} className="grid" /><text x={W - pad + 4} y={y(t) + 4} className="axis">{(t * 100).toFixed(0)}%</text></g>
      ))}
      <path d={`${d} L${x(t1)},${H - pad} L${x(t0)},${H - pad} Z`} className="area" />
      <path d={d} className="line" />
      <line x1={pad} x2={W - pad} y1={y(onchain / PPM)} y2={y(onchain / PPM)} className="mark" />
      <circle cx={x(t1)} cy={y(onchain / PPM)} r="4.5" className="dot" />
      {entries.map((e, i) => (
        <g key={"e" + i}><line x1={pad} x2={W - pad} y1={y(e.p / PPM)} y2={y(e.p / PPM)} className={e.side === 0 ? "entryL" : "entryS"} /><text x={pad + 4} y={y(e.p / PPM) - 4} className="axis">entry</text></g>
      ))}
      {liqs.filter((l) => l / PPM > lo && l / PPM < hi).map((l, i) => (
        <g key={"l" + i}><line x1={pad} x2={W - pad} y1={y(l / PPM)} y2={y(l / PPM)} className="liq" /><text x={pad + 4} y={y(l / PPM) - 4} className="axis liqt">liq</text></g>
      ))}
    </svg>
  );
}

export function TaperChart({ m, now }: { m: any; now: number }) {
  const W = 300, H = 90, pad = 8;
  const end = m.resolveTs;
  const start = Math.min(now, end - m.lockSecs - m.taperSecs * 1.6);
  const xs = Array.from({ length: 80 }, (_, i) => start + ((end - start) * i) / 79);
  const maxL = m.maxLeverageBps / BPS;
  const x = (t: number) => pad + ((t - start) / (end - start)) * (W - pad * 2);
  const y = (l: number) => H - pad - (l / maxL) * (H - pad * 2 - 10);
  const d = xs.map((t, i) => `${i ? "L" : "M"}${x(t).toFixed(1)},${y(leverageCapBps(t, m.resolveTs, m.taperSecs, m.lockSecs, m.maxLeverageBps) / BPS).toFixed(1)}`).join(" ");
  const nowL = leverageCapBps(now, m.resolveTs, m.taperSecs, m.lockSecs, m.maxLeverageBps) / BPS;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="taper">
      <line x1={pad} x2={W - pad} y1={y(1)} y2={y(1)} className="grid" />
      <text x={W - pad - 2} y={y(1) - 3} className="axis" textAnchor="end">1×</text>
      <text x={pad + 2} y={y(maxL) - 3} className="axis">{maxL}×</text>
      <path d={d} className="line" />
      <line x1={x(now)} x2={x(now)} y1={pad} y2={H - pad} className="mark" />
      <circle cx={x(now)} cy={y(nowL)} r="4" className="dot" />
      <text x={W - pad} y={H - 1} className="axis" textAnchor="end">resolution</text>
    </svg>
  );
}

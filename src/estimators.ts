import type { Bar, HelloSymbol, U64 } from '../vendor/makefun-bars.ts';

/**
 * Effective single-hop USDC pool depth for a multi-hop AMM price path:
 *   D_eff = (sum_i 1 / D_i)^(-1)
 * Returns 0 if any hop is missing or non-positive.
 */
export function effectiveDepthUsdc(depths: readonly U64[] | null | undefined): number {
  if (!depths || depths.length === 0) return 0;
  let invSum = 0;
  for (const raw of depths) {
    const d = Number(raw) / 1e6;
    if (!(d > 0) || !Number.isFinite(d)) return 0;
    invSum += 1 / d;
  }
  return invSum > 0 ? 1 / invSum : 0;
}

/** Causal linearly weighted moving average over the trailing W samples. */
function wma(arr: readonly number[], window: number): number {
  const n = Math.min(window, arr.length);
  if (n <= 0) return 0;
  let num = 0;
  let den = 0;
  const start = arr.length - n;
  for (let i = 0; i < n; i++) {
    const w = i + 1;
    num += w * arr[start + i]!;
    den += w;
  }
  return den > 0 ? num / den : arr[arr.length - 1]!;
}

/** Per-symbol causal online feature vector computed solely from bars up to seq. */
export interface SymbolFeatures {
  readonly sym: string;
  readonly n: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly lc: number;
  readonly sig: number;
  readonly r1: number;
  readonly r2: number;
  readonly r3: number;
  readonly r4: number;
  readonly r6: number;
  readonly oc: number;
  readonly ocZ: number;
  readonly r1Z: number;
  readonly r2Z: number;
  readonly hlZ: number;
  readonly vr: number;
  readonly z14: number;
  readonly z24: number;
  readonly fS: number;
  readonly sS: number;
  readonly curv: number;
  readonly hmaSlope: number;
  readonly er: number;
  readonly clp: number;
  readonly depth: number;
  isTwin: boolean;
  rel1: number;
  rel2: number;
  rel4: number;
}

/** Liquidity-weighted independent-universe market basket summary for bar seq. */
export interface BasketSnapshot {
  readonly br1: number;
  readonly br2: number;
  readonly br4: number;
  readonly br1Z: number;
  readonly bz14: number;
  readonly bz24: number;
  readonly bfS: number;
  readonly bsS: number;
  readonly bHma: number;
  readonly bSig: number;
  readonly bClp: number;
  readonly bHlZ: number;
  readonly bVR: number;
  readonly pos1: number;
  readonly neg1: number;
}

export interface BatchSnapshot {
  readonly fresh: ReadonlySet<string>;
  readonly out: ReadonlyMap<string, SymbolFeatures>;
  readonly list: readonly SymbolFeatures[];
  readonly indep: readonly SymbolFeatures[];
  readonly basket: BasketSnapshot;
}

interface EwlsState {
  s0: number;
  s1: number;
  s2: number;
  y0: number;
  y1: number;
}

interface SymbolSeries {
  readonly div: number;
  readonly o: number[];
  readonly h: number[];
  readonly l: number[];
  readonly c: number[];
  readonly lc: number[];
  readonly r: number[];
  readonly hmaRaw: number[];
  vS: number;
  vL: number;
  ema14: number;
  ema24: number;
  readonly fastEwls: EwlsState;
  readonly slowEwls: EwlsState;
  n: number;
}

interface PairSpreadState {
  ms: number;
  n: number;
}

const MAX_HISTORY = 96;

function stepEwls(st: EwlsState, isFirst: boolean, lc: number, lam: number): { level: number; slope: number } {
  if (isFirst) {
    st.s0 = 1;
    st.s1 = 0;
    st.s2 = 0;
    st.y0 = lc;
    st.y1 = 0;
    return { level: lc, slope: 0 };
  }
  const ns0 = lam * st.s0;
  const ns1 = lam * (st.s1 - st.s0);
  const ns2 = lam * (st.s2 - 2 * st.s1 + st.s0);
  const ny0 = lam * st.y0;
  const ny1 = lam * (st.y1 - st.y0);
  st.s0 = ns0 + 1;
  st.s1 = ns1;
  st.s2 = ns2;
  st.y0 = ny0 + lc;
  st.y1 = ny1;
  const det = st.s0 * st.s2 - st.s1 * st.s1;
  if (det > 1e-10) {
    return {
      level: (st.s2 * st.y0 - st.s1 * st.y1) / det,
      slope: (st.s0 * st.y1 - st.s1 * st.y0) / det,
    };
  }
  return { level: lc, slope: 0 };
}

/**
 * Strictly causal multi-symbol estimator bank computing:
 * - Hybrid Parkinson + close-to-open exponential volatility (vS, vL -> sig)
 * - Fast (0.58) & slow (0.88) exponentially-weighted local-linear slopes (EWLS)
 * - Causal zero-lag Hull Moving Average velocity (HMA)
 * - Kaufman Efficiency Ratio (ER), Close Location Position (CLP), EMA z-scores
 * - Online RMS return-spread twin detection (de-duplicates wrapped/staked twins
 *   like SOL/JITOSOL from basket breadth & return aggregation)
 * - Square-root-depth liquidity-weighted cross-sectional basket & relative z-scores.
 */
export class CausalEstimatorBank {
  private readonly hmaWindow: number;
  private readonly hmaHalf: number;
  private readonly hmaSqrt: number;
  private readonly series = new Map<string, SymbolSeries>();
  private readonly pairSpread = new Map<string, PairSpreadState>();

  constructor(symbols: readonly HelloSymbol[], hmaWindow: number) {
    this.hmaWindow = Math.max(4, Math.round(hmaWindow));
    this.hmaHalf = Math.max(2, Math.round(this.hmaWindow / 2));
    this.hmaSqrt = Math.max(2, Math.round(Math.sqrt(this.hmaWindow)));

    for (const s of symbols) {
      this.series.set(s.symbol, {
        div: 10 ** s.price_scale,
        o: [],
        h: [],
        l: [],
        c: [],
        lc: [],
        r: [],
        hmaRaw: [],
        vS: 0.0085 ** 2,
        vL: 0.0085 ** 2,
        ema14: 0,
        ema24: 0,
        fastEwls: { s0: 0, s1: 0, s2: 0, y0: 0, y1: 0 },
        slowEwls: { s0: 0, s1: 0, s2: 0, y0: 0, y1: 0 },
        n: 0,
      });
    }
  }

  public update(bars: readonly Bar[]): BatchSnapshot {
    const fresh = new Set<string>();
    const out = new Map<string, SymbolFeatures>();
    const list: SymbolFeatures[] = [];

    for (const bar of bars) {
      fresh.add(bar.symbol);
      const x = this.series.get(bar.symbol);
      if (x === undefined) continue;

      const o = Number(bar.o) / x.div;
      const h = Number(bar.h) / x.div;
      const l = Number(bar.l) / x.div;
      const c = Number(bar.c) / x.div;
      if (!(o > 0 && h > 0 && l > 0 && c > 0)) continue;

      const hi = Math.max(h, l);
      const loPrice = Math.min(h, l);
      const lo = Math.log(o);
      const lh = Math.log(hi);
      const ll = Math.log(loPrice);
      const lc = Math.log(c);

      const oc = lc - lo;
      const r1 = x.n > 0 ? lc - x.lc[x.lc.length - 1]! : oc;
      const hl = lh - ll;
      const barVar = (0.55 * (hl * hl)) / (4 * Math.LN2) + 0.45 * oc * oc;

      const isFirst = x.n === 0;
      if (isFirst) {
        x.vS = Math.max(barVar, 0.0032 ** 2);
        x.vL = 0.5 * x.vS + 0.5 * (0.0085 ** 2);
        x.ema14 = lo;
        x.ema24 = lo;
      } else {
        x.vS = 0.35 * Math.max(barVar, 1e-8) + 0.65 * x.vS;
        x.vL = 0.18 * Math.max(barVar, 1e-8) + 0.82 * x.vL;
        x.ema14 = (2 / 15) * lc + (13 / 15) * x.ema14;
        x.ema24 = (2 / 25) * lc + (23 / 25) * x.ema24;
      }

      const sig = Math.max(0.0032, Math.sqrt(x.vL));
      const fW = stepEwls(x.fastEwls, isFirst, lc, 0.58);
      const sW = stepEwls(x.slowEwls, isFirst, lc, 0.88);
      const fS = isFirst ? oc : fW.slope;
      const sS = isFirst ? 0 : sW.slope;

      x.o.push(o);
      x.h.push(hi);
      x.l.push(loPrice);
      x.c.push(c);
      x.lc.push(lc);
      x.r.push(r1);
      x.n++;

      const hw = 2 * wma(x.lc, this.hmaHalf) - wma(x.lc, this.hmaWindow);
      x.hmaRaw.push(hw);

      const hmaNow = wma(x.hmaRaw, this.hmaSqrt);
      const hmaPrev = x.hmaRaw.length >= 2 ? wma(x.hmaRaw.slice(0, -1), this.hmaSqrt) : lo;
      const hmaSlope = (hmaNow - hmaPrev) / sig;

      const len = x.lc.length;
      const firstOpenLog = Math.log(x.o[0]!);
      const retK = (k: number): number => (len > k ? lc - x.lc[len - 1 - k]! : lc - firstOpenLog);

      const ew = Math.min(6, len);
      let absSum = 0;
      for (let k = len - ew; k < len; k++) absSum += Math.abs(x.r[k]!);
      const netMove = ew < len ? Math.abs(lc - x.lc[len - 1 - ew]!) : Math.abs(lc - firstOpenLog);
      const er = absSum > 1e-9 ? netMove / absSum : 0;

      // Bound array memory while preserving full history needed for lookbacks
      if (x.lc.length > MAX_HISTORY) {
        x.o.shift();
        x.h.shift();
        x.l.shift();
        x.c.shift();
        x.lc.shift();
        x.r.shift();
      }
      if (x.hmaRaw.length > MAX_HISTORY) {
        x.hmaRaw.shift();
      }

      const rng = Math.max(1e-12, hi - loPrice);
      const feat: SymbolFeatures = {
        sym: bar.symbol,
        n: x.n,
        o,
        h: hi,
        l: loPrice,
        c,
        lc,
        sig,
        r1,
        r2: retK(2),
        r3: retK(3),
        r4: retK(4),
        r6: retK(6),
        oc,
        ocZ: oc / sig,
        r1Z: r1 / sig,
        r2Z: retK(2) / (sig * Math.SQRT2),
        hlZ: hl / (sig * 1.665),
        vr: Math.sqrt(x.vS / Math.max(1e-8, x.vL)),
        z14: (lc - x.ema14) / sig,
        z24: (lc - x.ema24) / sig,
        fS,
        sS,
        curv: fS - sS,
        hmaSlope,
        er,
        clp: (c - loPrice) / rng,
        depth: effectiveDepthUsdc(bar.c_depth),
        isTwin: false,
        rel1: 0,
        rel2: 0,
        rel4: 0,
      };
      out.set(bar.symbol, feat);
      list.push(feat);
    }

    // Deterministic lexical ordering
    list.sort((a, b) => (a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0));

    // Online RMS return-spread twin detection (e.g. JITOSOL vs SOL)
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const fi = list[i]!;
        const fj = list[j]!;
        const key = `${fi.sym}|${fj.sym}`;
        const dr = fi.r1 - fj.r1;
        const doc = fi.oc - fj.oc;
        const d2 = 0.5 * (dr * dr + doc * doc);
        let pd = this.pairSpread.get(key);
        if (pd === undefined) {
          pd = { ms: d2, n: 1 };
          this.pairSpread.set(key, pd);
        } else {
          pd.ms = 0.75 * pd.ms + 0.25 * d2;
          pd.n++;
        }
        const rms = Math.sqrt(pd.ms);
        const thresh = pd.n < 3 ? 0.0008 : 0.0015;
        if (rms <= thresh) {
          if (fi.depth >= fj.depth) fj.isTwin = true;
          else fi.isTwin = true;
        }
      }
    }

    const indep = list.filter((f) => !f.isTwin);
    const aggPool = indep.length > 0 ? indep : list;

    let ws = 0;
    let br1 = 0;
    let br2 = 0;
    let br4 = 0;
    let bz14 = 0;
    let bz24 = 0;
    let bfS = 0;
    let bsS = 0;
    let bHma = 0;
    let bSig = 0;
    let bClp = 0;
    let bHlZ = 0;
    let bVR = 0;
    let pos1 = 0;
    let neg1 = 0;

    for (const f of aggPool) {
      const w = Math.sqrt(Math.max(1, f.depth));
      ws += w;
      br1 += w * f.r1;
      br2 += w * f.r2;
      br4 += w * f.r4;
      bz14 += w * f.z14;
      bz24 += w * f.z24;
      bfS += w * f.fS;
      bsS += w * f.sS;
      bHma += w * f.hmaSlope;
      bSig += w * f.sig;
      bClp += w * f.clp;
      bHlZ += w * f.hlZ;
      bVR += w * f.vr;
      if (f.r1 > 0.0008) pos1++;
      if (f.r1 < -0.0005) neg1++;
    }

    if (ws > 0) {
      br1 /= ws;
      br2 /= ws;
      br4 /= ws;
      bz14 /= ws;
      bz24 /= ws;
      bfS /= ws;
      bsS /= ws;
      bHma /= ws;
      bSig /= ws;
      bClp /= ws;
      bHlZ /= ws;
      bVR /= ws;
    }

    const nI = Math.max(1, aggPool.length);
    for (const f of list) {
      f.rel1 = (f.r1 - br1) / f.sig;
      f.rel2 = (f.r2 - br2) / (f.sig * Math.SQRT2);
      f.rel4 = (f.r4 - br4) / (f.sig * 2);
    }

    const basket: BasketSnapshot = {
      br1,
      br2,
      br4,
      br1Z: br1 / Math.max(0.0032, bSig),
      bz14,
      bz24,
      bfS,
      bsS,
      bHma,
      bSig,
      bClp,
      bHlZ,
      bVR,
      pos1: pos1 / nI,
      neg1: neg1 / nI,
    };

    return { fresh, out, list, indep: aggPool, basket };
  }
}

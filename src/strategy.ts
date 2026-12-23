import type { BarsState, Fill } from '../vendor/makefun-bars.ts';
import type { StrategyConfig } from './config.ts';
import type { BatchSnapshot, SymbolFeatures } from './estimators.ts';

export type SleeveId = 'trend' | 'flush' | 'leader' | 'micro';

export interface PositionBook {
  readonly sleeve: SleeveId;
  readonly counterTrend: boolean;
  readonly entrySeq: number;
  entryPrice: number;
  peakPrice: number;
  readonly entrySig: number;
}

export interface ExitIntent {
  readonly symbol: string;
  readonly sleeve: SleeveId;
  readonly cooldownBars: number;
}

export interface EntryIntent {
  readonly symbol: string;
  readonly sleeve: SleeveId;
  readonly counterTrend: boolean;
  readonly targetWeightBps: number;
  readonly maxImpactBps: number;
  readonly minNotionalUsdc: number;
  readonly feature: SymbolFeatures;
  /** Maximum total open positions allowed when placing this sleeve's order. */
  readonly maxOpenPositionsCap: number;
  /** Group identifier limiting how many positions a multi-leg sleeve opens on one bar. */
  readonly sleeveGroupLimit?: number;
}

export interface StrategyPlan {
  readonly exits: readonly ExitIntent[];
  readonly entries: readonly EntryIntent[];
}

/**
 * Multi-sleeve causal trading strategy:
 *   - Sleeve A ('trend'): Early-Base Broad Curvature Ignition with zero-lag HMA
 *     velocity exit, adaptive volatility-multiple trailing stop, and counter-trend
 *     bounce profit lock.
 *   - Sleeve B1 ('flush'): Synchronized Broad-Basket Marubozu Capitulation Reversal
 *     targeting high-elasticity cross-sectional snapbacks after full-basket flushes.
 *   - Sleeve B2 ('leader'): Cross-Sectional Relative-Strength Leader Overlay capturing
 *     idiosyncratic breakouts with volatility-scaled trailing exits.
 *   - Sleeve C ('micro'): Deep-Pool Quiet-Regime Micro-Reversion operating strictly on
 *     high-depth pools with tight impact caps during prolonged flat/doldrum periods.
 */
export class CurvatureDispersionStrategy {
  private readonly cfg: StrategyConfig;
  private readonly books = new Map<string, PositionBook>();
  private readonly cooldownUntil = new Map<string, number>();
  private lastFlushSeq = -99;
  private lastTradeSeq = -99;

  constructor(cfg: StrategyConfig) {
    this.cfg = cfg;
  }

  /** Synchronize internal books & telemetry with ground-truth fills and positions. */
  public syncFillsAndPositions(
    state: BarsState,
    fills: readonly Fill[],
    features: ReadonlyMap<string, SymbolFeatures>,
  ): void {
    for (const fl of fills) {
      if (fl.status === 'filled') {
        this.lastTradeSeq = state.seq;
      }
      if (fl.status === 'filled' && fl.side === 'buy') {
        const bk = this.books.get(fl.symbol);
        const symMeta = state.symbols.get(fl.symbol);
        if (bk !== undefined && symMeta !== undefined) {
          const fillPrice = Number(fl.price) / 10 ** symMeta.price_scale;
          if (fillPrice > 0 && Number.isFinite(fillPrice)) {
            bk.entryPrice = fillPrice;
            const latestClose = features.get(fl.symbol)?.c ?? fillPrice;
            bk.peakPrice = Math.max(fillPrice, latestClose);
          }
        }
      }
    }

    for (const [sym, bk] of this.books) {
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty <= 0n) {
        this.books.delete(sym);
        continue;
      }
      const f = features.get(sym);
      if (f !== undefined && f.c > bk.peakPrice) {
        bk.peakPrice = f.c;
      }
    }
  }

  /** Record a newly submitted buy intent so subsequent bars track its entry metadata. */
  public recordBuySubmission(intent: EntryIntent, seq: number): void {
    this.books.set(intent.symbol, {
      sleeve: intent.sleeve,
      counterTrend: intent.counterTrend,
      entrySeq: seq,
      entryPrice: intent.feature.c,
      peakPrice: intent.feature.c,
      entrySig: intent.feature.sig,
    });
    if (intent.sleeve === 'flush') {
      this.lastFlushSeq = seq;
    }
  }

  /** Record cooldown after a sell order is emitted. */
  public recordSellSubmission(symbol: string, seq: number, cooldownBars: number): void {
    if (cooldownBars > 0) {
      this.cooldownUntil.set(symbol, seq + cooldownBars);
    }
  }

  public plan(state: BarsState, snap: BatchSnapshot): StrategyPlan {
    if (state.warmingUp || snap.list.length === 0) {
      return { exits: [], entries: [] };
    }

    const cfg = this.cfg;
    const { fresh, out, list, indep, basket } = snap;
    const exits: ExitIntent[] = [];
    const exited = new Set<string>();

    // ------------------------------------------------------------------
    // 1. Evaluate Exits on Open Positions (deterministic symbol order)
    // ------------------------------------------------------------------
    const heldSyms = [...this.books.keys()].sort();
    for (const sym of heldSyms) {
      if (!fresh.has(sym)) continue;
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty <= 0n) continue;
      const f = out.get(sym);
      const bk = this.books.get(sym);
      if (f === undefined || bk === undefined) continue;

      const held = state.seq - bk.entrySeq;
      const gain = Math.log(f.c / bk.entryPrice);
      const dd = Math.log(f.c / bk.peakPrice);
      const sig = Math.max(f.sig, bk.entrySig);
      const estRt = 0.005 + (f.depth > 0 ? (2 * 2500) / f.depth : 0.01);

      if (bk.sleeve === 'trend') {
        const bullDrift = basket.bsS > 0 && basket.bz14 > 0.7;
        const trailMult = bullDrift
          ? cfg.bullTrailMult
          : gain >= cfg.bearLockAt
            ? cfg.bearLockMult
            : cfg.bearTrailMult;
        const minHma = bullDrift ? cfg.bullMinHmaHold : cfg.bearMinHmaHold;
        const hmaExit = held >= minHma && basket.bHma < cfg.hmaExitSlope;
        const bounceTp =
          bk.counterTrend && held >= cfg.bounceHold && (basket.br1 < 0 || gain >= cfg.bounceTp);
        const hitHard = gain <= -cfg.hardStopMult * sig;
        const hitTrail = dd <= -trailMult * sig;
        if (hmaExit || hitHard || hitTrail || bounceTp) {
          exits.push({ symbol: sym, sleeve: 'trend', cooldownBars: 2 });
          exited.add(sym);
        }
      } else if (bk.sleeve === 'flush') {
        const minProfit = estRt + cfg.flushMinEdge;
        const hitTp = gain >= Math.max(minProfit, cfg.flushTpMult * bk.entrySig);
        const hitTrail = gain >= minProfit && dd <= -1.2 * sig;
        const hitStop = gain <= -cfg.flushStopMult * bk.entrySig;
        const hitTime = held >= cfg.flushMaxHold;
        if (hitTp || hitTrail || hitStop || hitTime) {
          exits.push({ symbol: sym, sleeve: 'flush', cooldownBars: 2 });
          exited.add(sym);
        }
      } else if (bk.sleeve === 'leader') {
        const hitTrail = gain >= 0.022 && dd <= -cfg.leaderTrailMult * sig;
        const hitStop = gain <= -cfg.leaderStopMult * bk.entrySig;
        const hitHma = held >= 4 && f.hmaSlope < -0.05;
        const hitTime = held >= cfg.leaderMaxHold;
        if (hitTrail || hitStop || hitHma || hitTime) {
          exits.push({ symbol: sym, sleeve: 'leader', cooldownBars: 3 });
          exited.add(sym);
        }
      } else {
        // 'micro'
        const hitTp = (held >= 1 && f.oc > 0 && gain > 0.008) || gain >= 2.2 * bk.entrySig;
        const hitStop = gain <= -1.8 * bk.entrySig;
        const hitTime = held >= cfg.microMaxHold;
        if (hitTp || hitStop || hitTime) {
          exits.push({ symbol: sym, sleeve: 'micro', cooldownBars: 2 });
          exited.add(sym);
        }
      }
    }

    const entries: EntryIntent[] = [];
    const plannedBuySyms = new Set<string>();
    const canEnter = (sym: string): boolean =>
      fresh.has(sym) &&
      !this.books.has(sym) &&
      !exited.has(sym) &&
      !plannedBuySyms.has(sym) &&
      state.seq >= (this.cooldownUntil.get(sym) ?? -1);

    const maxWeightTargetBps = Math.max(100, Math.min(2480, state.hello.caps.max_weight_bps - cfg.weightCapMarginBps));
    const scoredSeq = state.seq - state.warmupBars;

    // ------------------------------------------------------------------
    // 2. Sleeve A: Early-Base Broad Curvature Ignition
    // ------------------------------------------------------------------
    const seq0Ign = scoredSeq === 0 && basket.br1 >= cfg.seq0Br1 && basket.pos1 >= 0.95;
    const seq1Ign =
      scoredSeq === 1 && basket.br1 >= cfg.seq1Br1 && basket.pos1 >= 0.95 && basket.br2 >= cfg.seq1Br1;
    const posBaseOk =
      basket.bz14 <= 0 ||
      (basket.bz24 >= 0.15 && basket.bz24 <= cfg.bz24Max && basket.bHlZ >= cfg.posHlZ);
    const baseIgn =
      scoredSeq >= 2 &&
      basket.br1 >= cfg.baseBr1 &&
      basket.br2 >= cfg.br2Min &&
      basket.pos1 >= 0.95 &&
      basket.bz14 <= cfg.baseZMax &&
      posBaseOk;

    if (seq0Ign || seq1Ign || baseIgn) {
      const counterTrend = basket.bz14 < 0;
      const pool = basket.bHlZ >= 1.5 || seq0Ign ? list : indep;
      const cands = pool
        .filter((f) => canEnter(f.sym) && f.r1 > 0)
        .sort(
          (a, b) =>
            b.r1Z + 0.45 * b.er + 0.25 * b.clp - (a.r1Z + 0.45 * a.er + 0.25 * a.clp) ||
            (a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0),
        );
      for (const f of cands) {
        plannedBuySyms.add(f.sym);
        entries.push({
          symbol: f.sym,
          sleeve: 'trend',
          counterTrend,
          targetWeightBps: maxWeightTargetBps,
          maxImpactBps: cfg.bullImpactBps,
          minNotionalUsdc: cfg.mainMinNotionalUsdc,
          feature: f,
          maxOpenPositionsCap: Math.min(5, state.hello.caps.max_open_positions),
        });
      }
    }

    // ------------------------------------------------------------------
    // 3. Sleeve B1: Synchronized Broad-Basket Marubozu Capitulation
    // ------------------------------------------------------------------
    const highVolFlush =
      basket.neg1 >= 0.95 &&
      basket.br1 <= cfg.flushBr1Max &&
      basket.br1 >= -0.042 &&
      basket.bClp <= cfg.flushClpMax &&
      basket.bz14 <= cfg.flushZ14Max;
    const deepPinFlush =
      basket.neg1 >= 0.8 &&
      basket.bClp <= cfg.deepPinClpMax &&
      basket.bz14 <= cfg.deepPinZ14Max &&
      basket.br1Z <= -1.05;

    if ((highVolFlush || deepPinFlush) && state.seq - this.lastFlushSeq >= 5) {
      const cands = indep
        .filter((f) => canEnter(f.sym) && f.clp <= 0.22)
        .sort(
          (a, b) =>
            b.rel4 + 25 * b.sig - (a.rel4 + 25 * a.sig) ||
            (a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0),
        );
      for (const f of cands) {
        plannedBuySyms.add(f.sym);
        entries.push({
          symbol: f.sym,
          sleeve: 'flush',
          counterTrend: false,
          targetWeightBps: maxWeightTargetBps,
          maxImpactBps: cfg.flushImpactBps,
          minNotionalUsdc: cfg.mainMinNotionalUsdc,
          feature: f,
          maxOpenPositionsCap: state.hello.caps.max_open_positions,
          sleeveGroupLimit: cfg.flushMaxPositions,
        });
      }
    }

    // ------------------------------------------------------------------
    // 4. Sleeve B2: Cross-Sectional Relative-Strength Leader Breakout
    // ------------------------------------------------------------------
    if (this.books.size === 0 && plannedBuySyms.size === 0 && basket.br1 >= -0.008) {
      const byR4 = [...indep].sort(
        (a, b) => b.r4 - a.r4 || (a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0),
      );
      const top = byR4[0];
      if (
        top !== undefined &&
        canEnter(top.sym) &&
        top.n >= 4 &&
        top.rel2 >= cfg.leaderRel2Min &&
        top.clp >= 0.65 &&
        top.er >= 0.45 &&
        top.r1 > 0.006 &&
        top.z14 <= 2.2
      ) {
        plannedBuySyms.add(top.sym);
        entries.push({
          symbol: top.sym,
          sleeve: 'leader',
          counterTrend: false,
          targetWeightBps: maxWeightTargetBps,
          maxImpactBps: 55,
          minNotionalUsdc: cfg.mainMinNotionalUsdc,
          feature: top,
          maxOpenPositionsCap: state.hello.caps.max_open_positions,
          sleeveGroupLimit: 1,
        });
      }
    }

    // ------------------------------------------------------------------
    // 5. Sleeve C: Deep-Pool Quiet-Regime Micro-Reversion Overlay
    // ------------------------------------------------------------------
    const idleBars = state.seq - this.lastTradeSeq;
    if (
      idleBars >= cfg.microIdleBars &&
      this.books.size === 0 &&
      exited.size === 0 &&
      plannedBuySyms.size === 0 &&
      scoredSeq >= 2
    ) {
      const microWeight = Math.min(cfg.microWeightBps, maxWeightTargetBps);
      const cands = indep
        .filter(
          (f) =>
            canEnter(f.sym) &&
            f.depth >= 1_200_000 &&
            f.oc < 0 &&
            f.clp <= 0.45 &&
            f.r1 >= -0.025,
        )
        .sort(
          (a, b) =>
            b.depth / 1e6 - 1.5 * b.ocZ - (a.depth / 1e6 - 1.5 * a.ocZ) ||
            (a.sym < b.sym ? -1 : a.sym > b.sym ? 1 : 0),
        );
      for (const f of cands) {
        plannedBuySyms.add(f.sym);
        entries.push({
          symbol: f.sym,
          sleeve: 'micro',
          counterTrend: false,
          targetWeightBps: microWeight,
          maxImpactBps: 12,
          minNotionalUsdc: cfg.microMinNotionalUsdc,
          feature: f,
          maxOpenPositionsCap: state.hello.caps.max_open_positions,
          sleeveGroupLimit: 2,
        });
      }
    }

    return { exits, entries };
  }
}

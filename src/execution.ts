import { BPS, USDC_RAW, type BarsState, type OrderInput } from '../vendor/makefun-bars.ts';
import type { StrategyConfig } from './config.ts';
import type { CurvatureDispersionStrategy, SleeveId, StrategyPlan } from './strategy.ts';

/**
 * Exact BigInt upper bound on buy notional (quote units) such that:
 *   state.impactBps(symbol, spend) <= maxImpactBps
 * where spend = notional * (10000 - fee_bps) / 10000.
 */
export function maxBuyNotionalForImpact(
  state: BarsState,
  symbol: string,
  maxImpactBps: number,
  upperBound: bigint,
): bigint {
  if (upperBound <= 0n || maxImpactBps <= 0) return 0n;
  const depth = state.depthAt(symbol);
  if (depth === null || depth.length === 0) return 0n;
  for (const d of depth) if (d <= 0n) return 0n;

  const feeBps = BigInt(state.hello.fees.fee_bps);
  const netFactor = BPS - feeBps;
  if (netFactor <= 0n) return 0n;

  const quoteUnitScale = 10n ** BigInt(state.hello.capital.quote_scale);
  const prod = depth.reduce((p, d) => p * d, 1n);
  const sum = depth.reduce(
    (s, _d, i) => s + depth.reduce((p, d, j) => (j === i ? p : p * d), 1n),
    0n,
  );
  if (sum <= 0n) return 0n;

  const spendMax = (BigInt(maxImpactBps) * quoteUnitScale * prod) / (USDC_RAW * BPS * sum);
  if (spendMax <= 0n) return 0n;

  let notionalCap = (spendMax * BPS) / netFactor;
  if (notionalCap > upperBound) notionalCap = upperBound;

  const spendCheck = (notionalCap * netFactor) / BPS;
  const imp = state.impactBps(symbol, spendCheck);
  if (imp !== null && imp > BigInt(maxImpactBps)) {
    notionalCap = (notionalCap * 99n) / 100n;
  }
  return notionalCap;
}

/**
 * Translate a StrategyPlan into exact BigInt-sized protocol orders while enforcing
 * every harness invariant:
 * - Zero orders during warmup
 * - Only fresh symbols present in the current batch
 * - Full-exit sells prioritized before buys
 * - Exact cash accounting (sell proceeds never fund same-bar buys)
 * - Exact max_open_positions, max_orders_per_bar, max_weight_bps, min_notional,
 *   and AMM constant-product impact bounds.
 */
export function buildExecutionOrders(
  state: BarsState,
  freshSymbols: ReadonlySet<string>,
  plan: StrategyPlan,
  strategy: CurvatureDispersionStrategy,
  cfg: StrategyConfig,
): OrderInput[] {
  if (state.warmingUp) return [];

  const equity = state.equity;
  if (equity <= 0n) return [];

  const quoteUnitScale = 10n ** BigInt(state.hello.capital.quote_scale);
  const minNotionalProto = BigInt(state.hello.fees.min_notional_quote_units);
  const cashBuffer = BigInt(Math.round(cfg.cashBufferUsdc)) * quoteUnitScale;
  const maxOrders = state.hello.caps.max_orders_per_bar;
  const maxOpenProto = state.hello.caps.max_open_positions;
  const maxWeightProtoBps = BigInt(state.hello.caps.max_weight_bps);

  const orders: OrderInput[] = [];
  const openAtDecision = new Set<string>();
  const exitedThisBar = new Set<string>();
  for (const [sym, pos] of state.positions) {
    if (pos.qty > 0n) openAtDecision.add(sym);
  }

  // ------------------------------------------------------------------
  // Phase 1: Full-Exit Sells (prioritized first, deterministic order)
  // ------------------------------------------------------------------
  for (const exit of plan.exits) {
    if (orders.length >= maxOrders) break;
    if (!freshSymbols.has(exit.symbol)) continue;
    const pos = state.positions.get(exit.symbol);
    if (pos === undefined || pos.qty <= 0n) continue;

    orders.push({
      side: 'sell',
      symbol: exit.symbol,
      qty: pos.qty,
      max_slippage_bps: cfg.sellMaxSlippageBps,
    });
    exitedThisBar.add(exit.symbol);
    strategy.recordSellSubmission(exit.symbol, state.seq, exit.cooldownBars);
  }

  // ------------------------------------------------------------------
  // Phase 2: Impact-Capped & Cap-Verified Buys
  // ------------------------------------------------------------------
  let availableCash = state.cash > cashBuffer ? state.cash - cashBuffer : 0n;
  const sleeveCounts = new Map<SleeveId, number>();

  for (const intent of plan.entries) {
    if (orders.length >= maxOrders) break;
    const sym = intent.symbol;
    if (!freshSymbols.has(sym)) continue;

    const minTrade = BigInt(Math.round(intent.minNotionalUsdc)) * quoteUnitScale;
    const effectiveMin = minTrade > minNotionalProto ? minTrade : minNotionalProto;
    if (availableCash < effectiveMin) continue;

    // Enforce per-sleeve batch cap (e.g. flushMaxPositions = 3, micro = 2, leader = 1)
    const takenInSleeve = sleeveCounts.get(intent.sleeve) ?? 0;
    if (intent.sleeveGroupLimit !== undefined && takenInSleeve >= intent.sleeveGroupLimit) {
      continue;
    }

    // Enforce protocol max_open_positions (sells do not free slots until next bar open)
    if (!openAtDecision.has(sym) && openAtDecision.size >= maxOpenProto) continue;

    // Enforce strategy sleeve cap on net-open positions (excluding same-bar exits)
    let netOpen = 0;
    for (const s of openAtDecision) {
      if (!exitedThisBar.has(s)) netOpen++;
    }
    if (!openAtDecision.has(sym) && netOpen >= intent.maxOpenPositionsCap) continue;

    const close = state.close(sym);
    if (close === null || close <= 0n) continue;
    const pos = state.positions.get(sym);
    const heldValue = pos !== undefined && pos.qty > 0n ? state.value(sym, pos.qty, close) : 0n;

    const exactMaxWeightVal = (maxWeightProtoBps * equity) / BPS;
    const weightRoom = exactMaxWeightVal > heldValue ? exactMaxWeightVal - heldValue : 0n;
    if (weightRoom < effectiveMin) continue;

    const targetBps = BigInt(Math.max(0, Math.min(intent.targetWeightBps, state.hello.caps.max_weight_bps)));
    let notional = (targetBps * equity) / BPS;
    if (notional > weightRoom) notional = weightRoom;
    if (notional > availableCash) notional = availableCash;

    notional = maxBuyNotionalForImpact(state, sym, intent.maxImpactBps, notional);
    if (notional < effectiveMin || notional < minNotionalProto) continue;

    // Final exact invariant check matching BarsReplayEngine.submit()
    if ((heldValue + notional) * BPS > maxWeightProtoBps * equity) {
      notional = exactMaxWeightVal > heldValue ? exactMaxWeightVal - heldValue : 0n;
      if (notional < effectiveMin || notional < minNotionalProto) continue;
    }

    orders.push({
      side: 'buy',
      symbol: sym,
      notional_quote_units: notional,
      max_slippage_bps: cfg.buyMaxSlippageBps,
    });
    availableCash -= notional;
    openAtDecision.add(sym);
    sleeveCounts.set(intent.sleeve, takenInSleeve + 1);
    strategy.recordBuySubmission(intent, state.seq);
  }

  return orders;
}

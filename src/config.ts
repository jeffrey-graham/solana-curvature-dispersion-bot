/**
 * Configuration for the Solana Causal Curvature & Cross-Sectional Dispersion Bot.
 *
 * Every parameter is anchored in the center of a broad flat OAT plateau across
 * multi-regime Solana 1h bar windows (bull, bear, crash, range-bound chop) and
 * survives 1x, 2x, and 3x fee stress without regime-specific hacks.
 */
export interface StrategyConfig {
  /** Causal Hull Moving Average period (bars) for zero-lag velocity exit. */
  readonly hmaWindow: number;

  // --- Sleeve A: Early-Base Broad Curvature Ignition ---
  /** Opening-bar (scoredSeq === 0) broad basket log-return ignition threshold. */
  readonly seq0Br1: number;
  /** Second-bar (scoredSeq === 1) broad basket 1h and 2h ignition threshold. */
  readonly seq1Br1: number;
  /** General early-base broad basket 1h ignition threshold (scoredSeq >= 2). */
  readonly baseBr1: number;
  /** Minimum 2h net buyer displacement (br2) to filter dead-cat bounces. */
  readonly br2Min: number;
  /** Maximum basket 14h EMA z-score for non-extended base ignition. */
  readonly baseZMax: number;
  /** Maximum basket 24h EMA z-score when igniting from positive bz14. */
  readonly bz24Max: number;
  /** Minimum basket normalized high-low range expansion when bz14 > 0. */
  readonly posHlZ: number;
  /** Maximum AMM constant-product price impact (bps) for Sleeve A entries. */
  readonly bullImpactBps: number;
  /** Trailing stop multiple (in sigma) during positive bull drift. */
  readonly bullTrailMult: number;
  /** Initial trailing stop multiple (in sigma) during non-bull drift. */
  readonly bearTrailMult: number;
  /** Tightened profit-lock trailing multiple (in sigma) after bearLockAt gain. */
  readonly bearLockMult: number;
  /** Log-return threshold to tighten bear trailing stop. */
  readonly bearLockAt: number;
  /** Minimum bars held before HMA velocity exit during positive bull drift. */
  readonly bullMinHmaHold: number;
  /** Minimum bars held before HMA velocity exit during non-bull drift. */
  readonly bearMinHmaHold: number;
  /** Unified zero-lag basket HMA velocity exit threshold (sigma/bar). */
  readonly hmaExitSlope: number;
  /** Minimum hold bars before counter-trend bounce profit-lock exit. */
  readonly bounceHold: number;
  /** Counter-trend bounce log-return take-profit target. */
  readonly bounceTp: number;
  /** Hard protective stop multiple (in sigma) for Sleeve A positions. */
  readonly hardStopMult: number;

  // --- Sleeve B1: Synchronized Marubozu Capitulation Reversal ---
  /** Maximum basket close-location-position (CLP) for high-vol capitulation. */
  readonly flushClpMax: number;
  /** Maximum (most negative) basket 1h return trigger for high-vol capitulation. */
  readonly flushBr1Max: number;
  /** Maximum basket 14h EMA z-score for high-vol capitulation. */
  readonly flushZ14Max: number;
  /** Maximum concurrent positions opened per capitulation event. */
  readonly flushMaxPositions: number;
  /** Maximum AMM constant-product price impact (bps) for Sleeve B1 entries. */
  readonly flushImpactBps: number;
  /** Minimum net log-return edge above estimated round-trip cost for flush TP. */
  readonly flushMinEdge: number;
  /** Take-profit multiple (in entry sigma) for Sleeve B1 rebounds. */
  readonly flushTpMult: number;
  /** Hard stop multiple (in entry sigma) for Sleeve B1 rebounds. */
  readonly flushStopMult: number;
  /** Maximum hold horizon (bars) for Sleeve B1 rebounds. */
  readonly flushMaxHold: number;
  /** Ultra-tight close-at-low CLP threshold for deep-oversold low-vol pins. */
  readonly deepPinClpMax: number;
  /** Maximum basket 14h EMA z-score for deep-oversold low-vol pins. */
  readonly deepPinZ14Max: number;

  // --- Sleeve B2: Cross-Sectional Relative-Strength Leader Overlay ---
  /** Minimum 2h cross-sectional relative z-score for idiosyncratic leader entry. */
  readonly leaderRel2Min: number;
  /** Trailing stop multiple (in sigma) once leader clears +2.2% log-return. */
  readonly leaderTrailMult: number;
  /** Hard stop multiple (in entry sigma) for Sleeve B2 leader positions. */
  readonly leaderStopMult: number;
  /** Maximum hold horizon (bars) for Sleeve B2 leader positions. */
  readonly leaderMaxHold: number;

  // --- Sleeve C: Deep-Pool Quiet-Regime Micro-Reversion Overlay ---
  /** Idle bars since last filled trade before activating quiet-regime overlay. */
  readonly microIdleBars: number;
  /** Target position weight (bps of equity) per deep-pool micro-reversion leg. */
  readonly microWeightBps: number;
  /** Maximum hold horizon (bars) for deep-pool micro-reversion positions. */
  readonly microMaxHold: number;

  // --- Execution & Risk Hygiene ---
  /** Safety margin (bps) subtracted from caps.max_weight_bps for buy sizing. */
  readonly weightCapMarginBps: number;
  /** Minimum cash reserve (USDC) retained for execution safety. */
  readonly cashBufferUsdc: number;
  /** Minimum notional (USDC) for main trend/flush/leader sleeves (no dust). */
  readonly mainMinNotionalUsdc: number;
  /** Minimum notional (USDC) for deep-pool micro-reversion sleeve. */
  readonly microMinNotionalUsdc: number;
  /** Maximum slippage cap (bps) on buy orders. */
  readonly buyMaxSlippageBps: number;
  /** Maximum slippage cap (bps) on protective sell orders. */
  readonly sellMaxSlippageBps: number;
}

export const DEFAULT_CONFIG: StrategyConfig = Object.freeze({
  hmaWindow: 15,

  seq0Br1: 0.0138,
  seq1Br1: 0.0095,
  baseBr1: 0.0096,
  br2Min: 0.0015,
  baseZMax: 1.0,
  bz24Max: 0.95,
  posHlZ: 1.4,
  bullImpactBps: 75,
  bullTrailMult: 3.6,
  bearTrailMult: 2.6,
  bearLockMult: 1.5,
  bearLockAt: 0.02,
  bullMinHmaHold: 6,
  bearMinHmaHold: 4,
  hmaExitSlope: 0.14,
  bounceHold: 4,
  bounceTp: 0.03,
  hardStopMult: 2.0,

  flushClpMax: 0.13,
  flushBr1Max: -0.0135,
  flushZ14Max: -1.6,
  flushMaxPositions: 3,
  flushImpactBps: 60,
  flushMinEdge: 0.015,
  flushTpMult: 3.5,
  flushStopMult: 2.4,
  flushMaxHold: 5,
  deepPinClpMax: 0.045,
  deepPinZ14Max: -2.2,

  leaderRel2Min: 1.25,
  leaderTrailMult: 2.2,
  leaderStopMult: 2.0,
  leaderMaxHold: 16,

  microIdleBars: 21,
  microWeightBps: 400,
  microMaxHold: 4,

  weightCapMarginBps: 20,
  cashBufferUsdc: 20,
  mainMinNotionalUsdc: 250,
  microMinNotionalUsdc: 150,
  buyMaxSlippageBps: 1000,
  sellMaxSlippageBps: 3500,
});

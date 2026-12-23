# Solana Curvature & Cross-Sectional Dispersion Bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/jeffrey-graham/solana-curvature-dispersion-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/jeffrey-graham/solana-curvature-dispersion-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

An original, strictly causal, zero-dependency Node 22 TypeScript trading bot for the [u-anhtan7d123 Hourly Solana Trading (`bars-replay/v1`)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e) competition on [make.fun](https://make.fun).

## Mathematical Architecture

Because Solana 1h bar feeds in `bars-replay/v1` carry `v: null` and multi-hop constant-product AMM pool depths (`c_depth`), the strategy derives all state strictly causally from OHLC geometry and exact effective pool depth $D_{\text{eff}} = \left(\sum_i D_i^{-1}\right)^{-1}$:

1. **Online Causal Estimator Bank (`src/estimators.ts`)**:
   - **Hybrid Range + Close-to-Open Exponential Volatility**: blends Parkinson range variance and close-to-open variance across fast ($\alpha = 0.35$) and slow ($\alpha = 0.18$) horizons for scale-invariant z-scoring.
   - **Exponentially-Weighted Local-Linear Regression (`EWLS`)**: tracks fast ($\lambda = 0.58$) and slow ($\lambda = 0.88$) log-price slopes and curvature without lookahead.
   - **Causal Zero-Lag Hull Moving Average (`HMA(15)`)**: computes volatility-normalized basket velocity (`bHma`) for responsive top detection.
   - **Online RMS Return-Spread Twin Detection**: detects wrapped/staked twins (e.g., `JITOSOL` vs `SOL`) from online return-spread RMS so basket breadth and liquidity-weighted cross-sectional aggregates (`br1`, `br2`, `bz14`, `bz24`, `bHma`, `bClp`, `bHlZ`, `rel2`, `rel4`) never double-count pegged instruments.
2. **Four-Sleeve Causal Portfolio Engine (`src/strategy.ts`)**:
   - **Sleeve A — Early-Base Broad Curvature Ignition (`trend`)**: enters broad synchronized upward ignitions requiring positive 2h net buyer displacement (`br2 > 0`) from non-overextended bases, ranking candidates by volatility-normalized thrust, Kaufman Efficiency Ratio (`er`), and Close Location Position (`clp`). Exits cleanly via unified zero-lag `HMA(15)` velocity decay, adaptive volatility-multiple trailing stops, and counter-trend bounce locks.
   - **Sleeve B1 — Synchronized Marubozu Capitulation Reversal (`flush`)**: targets full-basket liquidation bars pinned at the bar low (`bClp <= 0.13` in high-vol flushes or ultra-tight `bClp <= 0.045` in deep low-vol oversold flushes), allocating to top high-elasticity rebound candidates with cost-aware profit targets and tight time/stop horizons.
   - **Sleeve B2 — Cross-Sectional Relative-Strength Leader Overlay (`leader`)**: captures idiosyncratic cross-sectional breakouts (`rel2 >= 1.25`, `er >= 0.45`, `clp >= 0.65`) when the broader basket is stable, letting winners run under a volatility-scaled trailing stop and asset HMA exit.
   - **Sleeve C — Deep-Pool Quiet-Regime Micro-Reversion (`micro`)**: activates only after prolonged idle flat stretches (`>= 21` bars) on high-depth pools (`>= $1.2M`, `<= 12 bp` AMM impact cap) at small `4%` equity sizing to capture short-horizon negative close-to-open mean reversion without introducing drawdown or fee drag.
3. **Pure-BigInt Execution & AMM Impact Hygiene (`src/execution.ts`)**:
   - Closed-form BigInt AMM impact ceiling (`maxBuyNotionalForImpact`) verified against `state.impactBps`.
   - Exact enforcement of `state.warmingUp`, `freshSymbols`, `max_open_positions`, `max_orders_per_bar`, `max_weight_bps`, `min_notional_quote_units`, and strict cash accounting (sell proceeds never fund same-bar buys).

## Local Verification Results

Ran locally via Node `v22.24.0` (`node --test tests/*.test.ts`, official kit level `223` `makefun grade-local --driver process`, and subprocess replay across 7 official Solana 1h bar windows):

| Window (Bars) | Buy & Hold (1x) | Bot 1x PnL | Bot 2x PnL | Bot 3x PnL | Max DD | Trades | Non-End Rej |
|---|---:|---:|---:|---:|---:|---:|---:|
| `dev` (136h) | -$869.34 | **+$286.77** | +$226.00 | +$165.54 | 0.93% | 34 | 0 |
| `gorun` (72h) | -$208.19 | **+$347.34** | +$308.14 | +$269.07 | 0.54% | 22 | 0 |
| `dec10` (72h) | -$497.49 | **+$352.67** | +$299.88 | +$247.33 | 0.92% | 23 | 0 |
| `dec15` (72h) | -$619.02 | **+$158.75** | +$120.29 | +$81.96 | 0.73% | 19 | 0 |
| `dec19` (72h) | -$588.55 | **+$152.03** | +$130.32 | +$108.64 | 0.51% | 12 | 0 |
| `dec18` (72h) | +$178.75 | **+$685.37** | +$661.54 | +$637.75 | 0.92% | 16 | 0 |
| `dec17` (72h) | +$1,147.96 | **+$1,301.91** | +$1,257.17 | +$1,212.57 | 2.06% | 18 | 0 |
| **7-Window Total** | **-$1,455.88** | **+$3,284.85** | **+$3,003.35** | **+$2,722.85** | **2.06%** | **144** | **0** |

- **Official `makefun grade-local` (`dev`, kit level 223)**: `valid: true`, `net_pnl_quote_units: 286774122` (`+$286.77`), `cost_sensitivity (2x): 226492710` (`+$226.49`), `max_drawdown: 0.93%`, `trades: 34`, `rejected: 0`, `l1.reproduced: true`, `no_future_bars: true`.
- **Causality & Determinism**: 2-run bit-identical action log (`action_log_sha256: 4dc3163ffa46e6b04d83d277138eca09adb1d7a695d5efa39b5d3bff7caf14aa`), prefix-invariance (`68/68` bars, `0` mismatches), timestamp-shift invariance (`+197h`, `0` diff batches), start-offset aligned match ratio `1.000`.
- **Robustness Stress Suite**: `65/65 (100%)` rolling 72h `dev` compliance (`min_trades = 8`, `0` non-end rejections); `72/72 (100.0%)` `±15%` one-at-a-time parameter sensitivity pass rate across all 36 tuned parameters; `34/35 (97.1%)` pass rate under 5-seed `2%` bar-gap + `+2 bp` extra slippage stress (`0` non-gap rejections).

## Running & Testing

```bash
# Run unit and chaos edge-case tests
npm test

# Run the bot over stdin/stdout (bars-replay/v1 protocol)
node main.ts
```

## License

MIT — see [LICENSE](LICENSE).

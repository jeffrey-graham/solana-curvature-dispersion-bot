import type { BarsState, BarsStrategy, Batch, OrderInput } from '../vendor/makefun-bars.ts';
import { DEFAULT_CONFIG, type StrategyConfig } from './config.ts';
import { CausalEstimatorBank } from './estimators.ts';
import { buildExecutionOrders } from './execution.ts';
import { CurvatureDispersionStrategy } from './strategy.ts';

/**
 * Factory producing a deterministic, strictly causal BarsStrategy wired with
 * CausalEstimatorBank, CurvatureDispersionStrategy, and exact BigInt execution.
 */
export function createBotHandler(cfg: StrategyConfig = DEFAULT_CONFIG): BarsStrategy {
  let estimators: CausalEstimatorBank | null = null;
  let strategy: CurvatureDispersionStrategy | null = null;

  return {
    onHello(state: BarsState): void {
      estimators = new CausalEstimatorBank(state.hello.symbols, cfg.hmaWindow);
      strategy = new CurvatureDispersionStrategy(cfg);
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      if (estimators === null) {
        estimators = new CausalEstimatorBank(state.hello.symbols, cfg.hmaWindow);
      }
      if (strategy === null) {
        strategy = new CurvatureDispersionStrategy(cfg);
      }

      const snap = estimators.update(batch.bars);
      strategy.syncFillsAndPositions(state, batch.fills, snap.out);
      const plan = strategy.plan(state, snap);
      return buildExecutionOrders(state, snap.fresh, plan, strategy, cfg);
    },
  };
}

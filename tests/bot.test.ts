import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BPS,
  BarsState,
  PROTOCOL,
  type Bar,
  type Batch,
  type Hello,
  type HelloSymbol,
  type OrderInput,
} from '../vendor/makefun-bars.ts';
import { createBotHandler } from '../src/bot.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import { CausalEstimatorBank, effectiveDepthUsdc } from '../src/estimators.ts';
import { maxBuyNotionalForImpact } from '../src/execution.ts';

function makeSymbols(): HelloSymbol[] {
  return [
    { symbol: 'SOL', mint: 'So11111111111111111111111111111111111111112', price_scale: 6, qty_scale: 9 },
    { symbol: 'JITOSOL', mint: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', price_scale: 6, qty_scale: 9 },
    { symbol: 'RAY', mint: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R', price_scale: 6, qty_scale: 6 },
    { symbol: 'WIF', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', price_scale: 6, qty_scale: 6 },
    { symbol: 'POPCAT', mint: '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr', price_scale: 6, qty_scale: 6 },
    { symbol: 'FARTCOIN', mint: '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump', price_scale: 6, qty_scale: 6 },
    { symbol: 'WETH', mint: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', price_scale: 6, qty_scale: 8 },
  ];
}

function makeHello(overrides: Partial<Hello> = {}): Hello {
  return {
    type: 'hello',
    protocol: PROTOCOL,
    seed: '42',
    symbols: makeSymbols(),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
    bar_interval: '1h',
    first_close_ms: 1_700_000_000_000,
    caps: {
      max_open_positions: 6,
      max_orders_per_bar: 8,
      max_weight_bps: 2500,
      shorts: false,
      leverage: false,
    },
    fees: {
      fee_bps: 25,
      slippage_bps: 5,
      min_notional_quote_units: '10000000',
    },
    latency_bars: 1,
    ...overrides,
  };
}

function makeBar(
  symbol: string,
  t: number,
  o: number,
  h: number,
  l: number,
  c: number,
  depthsUsdc: number[],
): Bar {
  const toU64 = (v: number): string => String(Math.max(1, Math.round(v * 1e6)));
  const d = depthsUsdc.map((x) => String(Math.max(0, Math.round(x * 1e6))));
  return { symbol, t, o: toU64(o), h: toU64(h), l: toU64(l), c: toU64(c), v: null, o_depth: d, c_depth: d };
}

function makeBatch(seq: number, bars: Bar[], cashUsdc = 10_000, equityUsdc = 10_000): Batch {
  const t = 1_700_000_000_000 + seq * 3_600_000;
  return {
    type: 'batch',
    seq,
    t,
    bars,
    fills: [],
    account: {
      cash_quote_units: String(Math.round(cashUsdc * 1e6)),
      positions: [],
      equity_quote_units: String(Math.round(equityUsdc * 1e6)),
    },
  };
}

test('effectiveDepthUsdc handles single-hop, multi-hop, and zero-depth pools', () => {
  assert.equal(effectiveDepthUsdc(['4000000000000']), 4_000_000);
  assert.ok(Math.abs(effectiveDepthUsdc(['2000000000000', '2000000000000']) - 1_000_000) < 1e-6);
  assert.equal(effectiveDepthUsdc(['0', '5000000000000']), 0);
  assert.equal(effectiveDepthUsdc([]), 0);
  assert.equal(effectiveDepthUsdc(null), 0);
});

test('maxBuyNotionalForImpact strictly bounds AMM impact and handles zero-depth pools', () => {
  const hello = makeHello();
  const state = new BarsState(hello);
  const b = makeBatch(0, [
    makeBar('SOL', hello.first_close_ms, 100, 102, 99, 101, [5_000_000]),
    makeBar('WETH', hello.first_close_ms, 3000, 3050, 2980, 3040, [400_000, 5_000_000]),
    makeBar('JITOSOL', hello.first_close_ms, 115, 117, 114, 116, [0, 5_000_000]),
  ]);
  state.applyBatch(b);

  // Zero-depth pool must return 0n
  assert.equal(maxBuyNotionalForImpact(state, 'JITOSOL', 75, 2_480_000_000n), 0n);

  // Shallow pool must be capped below requested notional and satisfy exact impactBps <= 35
  const capped = maxBuyNotionalForImpact(state, 'WETH', 35, 2_480_000_000n);
  assert.ok(capped > 0n && capped < 2_480_000_000n);
  const spend = (capped * (BPS - 25n)) / BPS;
  const imp = state.impactBps('WETH', spend);
  assert.ok(imp !== null && imp <= 35n, `expected impact <= 35 bps, got ${imp}`);
});

test('CausalEstimatorBank identifies staked twin (SOL/JITOSOL) without falsely tagging WETH', () => {
  const syms = makeSymbols();
  const bank = new CausalEstimatorBank(syms, DEFAULT_CONFIG.hmaWindow);
  const t0 = 1_700_000_000_000;
  const snap = bank.update([
    makeBar('SOL', t0, 100, 102, 99.8, 101.6, [6_000_000]),
    makeBar('JITOSOL', t0, 115, 117.3, 114.77, 116.84, [800_000]),
    makeBar('WETH', t0, 3000, 3060, 2995, 3042, [600_000]),
    makeBar('RAY', t0, 2, 2.05, 1.99, 2.04, [3_000_000]),
    makeBar('WIF', t0, 1, 1.03, 0.99, 1.025, [1_500_000]),
    makeBar('POPCAT', t0, 0.5, 0.52, 0.495, 0.517, [900_000]),
    makeBar('FARTCOIN', t0, 0.8, 0.84, 0.79, 0.835, [1_400_000]),
  ]);

  assert.equal(snap.out.get('JITOSOL')?.isTwin, true);
  assert.equal(snap.out.get('SOL')?.isTwin, false);
  assert.equal(snap.out.get('WETH')?.isTwin, false);
  assert.equal(snap.indep.length, 6);
});

test('warmup_bars emits strictly zero orders during warmup and trades cleanly after', () => {
  const hello = makeHello({ warmup_bars: 3 });
  const state = new BarsState(hello);
  const bot = createBotHandler(DEFAULT_CONFIG);
  bot.onHello?.(state);

  const syms = hello.symbols;
  for (let seq = 0; seq < 3; seq++) {
    const t = hello.first_close_ms + seq * 3_600_000;
    const bars = syms.map((s) => makeBar(s.symbol, t, 100, 104, 99.5, 103, [5_000_000]));
    const batch = makeBatch(seq, bars);
    state.applyBatch(batch);
    const orders = bot.onBatch(state, batch);
    assert.equal(state.warmingUp, true);
    assert.equal(orders.length, 0, `expected 0 orders during warmup seq=${seq}`);
  }

  // First scored bar (seq === 3) with strong broad thrust should emit valid orders
  const t3 = hello.first_close_ms + 3 * 3_600_000;
  const bars3 = syms.map((s, idx) =>
    makeBar(s.symbol, t3, 103, 106.5 + idx * 0.1, 102.9, 105.5 + idx * 0.1, [5_000_000]),
  );
  const batch3 = makeBatch(3, bars3);
  state.applyBatch(batch3);
  const orders3 = bot.onBatch(state, batch3);
  assert.equal(state.warmingUp, false);
  assert.ok(orders3.length > 0 && orders3.length <= hello.caps.max_orders_per_bar);
});

test('chaos edge cases: missing bars, zero depth, low cash, tight caps, and determinism', () => {
  const hello = makeHello({
    caps: {
      max_open_positions: 2,
      max_orders_per_bar: 2,
      max_weight_bps: 1500,
      shorts: false,
      leverage: false,
    },
  });

  function runSequence(): OrderInput[][] {
    const state = new BarsState(hello);
    const bot = createBotHandler(DEFAULT_CONFIG);
    bot.onHello?.(state);
    const allOrders: OrderInput[][] = [];

    // Bar 0: strong opening thrust, but JITOSOL has 0 depth and WETH is missing (gapped)
    const b0 = makeBatch(
      0,
      [
        makeBar('SOL', hello.first_close_ms, 100, 102.5, 99.9, 102.1, [6_000_000]),
        makeBar('JITOSOL', hello.first_close_ms, 115, 117.8, 114.9, 117.4, [0]),
        makeBar('RAY', hello.first_close_ms, 2.0, 2.06, 1.99, 2.05, [3_000_000]),
        makeBar('WIF', hello.first_close_ms, 1.0, 1.03, 0.995, 1.024, [1_500_000]),
        makeBar('POPCAT', hello.first_close_ms, 0.5, 0.515, 0.498, 0.512, [900_000]),
        makeBar('FARTCOIN', hello.first_close_ms, 0.8, 0.83, 0.798, 0.822, [1_400_000]),
      ],
      10_000,
      10_000,
    );
    state.applyBatch(b0);
    const o0 = bot.onBatch(state, b0);
    allOrders.push(o0);

    // Must respect max_orders_per_bar === 2, max_open_positions === 2, max_weight_bps === 1500, and skip 0-depth/missing
    assert.ok(o0.length <= 2);
    for (const o of o0) {
      assert.notEqual(o.symbol, 'JITOSOL');
      assert.notEqual(o.symbol, 'WETH');
      if (o.side === 'buy') {
        assert.ok(BigInt(o.notional_quote_units) * BPS <= 1500n * 10_000_000_000n);
      }
    }

    // Bar 1: tiny cash ($30) -> must emit 0 buys
    const b1 = makeBatch(
      1,
      [
        makeBar('SOL', hello.first_close_ms + 3_600_000, 102.1, 104.5, 102.0, 104.2, [6_000_000]),
        makeBar('RAY', hello.first_close_ms + 3_600_000, 2.05, 2.11, 2.04, 2.10, [3_000_000]),
        makeBar('WIF', hello.first_close_ms + 3_600_000, 1.024, 1.055, 1.02, 1.05, [1_500_000]),
        makeBar('POPCAT', hello.first_close_ms + 3_600_000, 0.512, 0.528, 0.51, 0.525, [900_000]),
        makeBar('FARTCOIN', hello.first_close_ms + 3_600_000, 0.822, 0.85, 0.82, 0.845, [1_400_000]),
      ],
      30,
      10_000,
    );
    state.applyBatch(b1);
    const o1 = bot.onBatch(state, b1);
    allOrders.push(o1);
    assert.equal(o1.length, 0);

    return allOrders;
  }

  // Exact bit-identical determinism across independent runs
  const runA = runSequence();
  const runB = runSequence();
  assert.deepEqual(runA, runB);
});

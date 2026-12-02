// Seimbang30 — fixed-mix xStocks bot for stocks-race-24h-20261202-0400.
//
// Idea: one-minute prices are mostly noise and a full round trip costs ~42 bps,
// so neither scalping nor momentum pays. Instead hold an equal fixed mix of the
// four assets (23% of equity each, 8% cash buffer) and rebalance back to target
// every 20 bars, trading only deviations over $1. The buffer funds the buys:
// sells in one reply never fund that reply's buys, so a fully-invested book
// could not rebalance at all. No stop-loss: in 1-minute noise a stop costs more
// than it saves. Fully deterministic: every decision is a pure function of the
// closes seen so far and the account the harness reports.

import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const TARGET_BPS = 2300n; // 23% of equity per asset
const REBALANCE_EVERY = 20; // bars between rebalance checks
const MIN_DEVIATION = 1_000_000n; // $1 in quote units: smaller corrections are skipped
const MAX_SLIPPAGE_BPS = 200; // a 1-minute jump over 2% rejects the order instead

let started = false;

await runBars({
  onBatch(state) {
    if (state.warmingUp) return [];
    const priced = state.hello.symbols
      .map((s) => s.symbol)
      .filter((symbol) => state.close(symbol) !== null);
    if (priced.length === 0) return [];

    // First tradeable batch: buy the fixed mix, 23% of equity per asset.
    if (!started) {
      started = true;
      const slice = (state.equity * TARGET_BPS) / 10_000n;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (slice < minNotional) return [];
      return priced.map((symbol): BuyInput => ({
        side: 'buy',
        symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }

    // Rebalance only on the 20-bar grid; between grids do nothing.
    if (state.seq % REBALANCE_EVERY !== 0) return [];

    const orders: Array<BuyInput | SellInput> = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let cashLeft = state.cash;
    for (const symbol of priced) {
      const close = state.close(symbol);
      if (close === null) continue;
      const target = (state.equity * TARGET_BPS) / 10_000n;
      const held = state.positions.get(symbol);
      const current = held === undefined ? 0n : state.value(symbol, held.qty, close);
      if (current > target + MIN_DEVIATION) {
        // Sell the excess value. qty = value * 10^(qty+price) / (close * 10^quote).
        const meta = state.symbols.get(symbol);
        if (meta === undefined) continue;
        const excess = current - target;
        const qty =
          (excess * 10n ** BigInt(meta.qty_scale + meta.price_scale)) /
          (close * 10n ** BigInt(state.hello.capital.quote_scale));
        if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (target > current + MIN_DEVIATION) {
        // Buy the shortfall, limited by the cash actually on hand and by the
        // 50%-of-equity position cap (weightRoom already nets the holding).
        const shortfall = target - current;
        const room = state.weightRoom(symbol);
        const spendable = shortfall < room ? shortfall : room;
        const spend = spendable < cashLeft ? spendable : cashLeft;
        if (spend >= minNotional) {
          orders.push({
            side: 'buy',
            symbol,
            notional_quote_units: spend,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          cashLeft -= spend;
        }
      }
    }
    return orders;
  },
});

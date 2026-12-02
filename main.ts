// DipSnap: a tokenized-stocks scalp bot for make.fun's
// "Race a tokenized stock trading bot live for 24 hours" bounty.
//
// What the dev window says (this race's frozen 24h window: 1,440 one-minute
// bars each of NVDAX, QQQX, SPYX and TSLAX, 1 Dec 04:00 UTC to 2 Dec 04:00 UTC;
// the window drifts up only slightly, buy-and-hold nets +$1.96 with 4 trades,
// while every kit trend baseline loses $32-$65):
//   - Sharp 5-minute drops bounce. A 5-minute return of -40 bps or worse on
//     NVDAX is followed by +28 bps on average over the next 60 minutes
//     (median +40 bps, n = 59); TSLAX 5-minute drops of -25 bps or worse
//     average +40 bps over the next 15 minutes and +66 bps over 60 (n = 15).
//     QQQX and SPYX drops are rare on this window (n = 14 and 14 for a
//     15-minute -25 bps drop) but bounce hard (+37/+33 bps at 30 minutes).
//     The bounce is only worth catching after the drop stops falling: buying
//     the signal bar itself loses money, because the drop keeps going for a
//     few bars; buying once the close has bounced 5 bps off its 5-bar low
//     captures it.
//   - The 15-minute drop does NOT work here: the same dip-bounce idea on a
//     15-minute window loses -$7.33 on its own, and adding it to the 5-minute
//     signal turns +$7.47 into -$4.26. A 15-minute drop is a downtrend, not a
//     dislocation. So the bot arms only on the 5-minute drop.
//   - The bounce plays out over about 75 minutes and then fades: a fixed
//     75-bar hold beats 60 (+$9.89) and 105 (+$10.96) on the full window,
//     and is the only hold length with both halves of the window at or above
//     zero. Take-profit steps sell too early into a still-rising bounce and
//     lose money (-$6.59 for the same entries).
//   - Neighbouring parameter choices all stay positive (hold 70-80:
//     +$10.10 to +$12.67; NVDAX threshold -55: +$10.64; confirm 3-5 bps:
//     +$12.67 to +$13.79), so the pick sits on a plateau, not a spike.
//     Honest caveat: the edge is regime-dependent — the first 12 hours of the
//     window make +$10.70 and the second 12 hours only +$0.17 — so a quiet
//     race window may see few or flat trades (the dev window averages ~24
//     trades per 720-bar half, above the 20-trade guardrail).
//
// How it trades (every constant below was picked on the dev window and kept round):
//   - Arm: an asset's 5-minute return falls to its threshold (NVDAX -60 bps,
//     TSLAX/QQQX/SPYX -25 bps). The deeper NVDAX threshold matches its
//     higher 1-minute volatility (std 9.4 bps vs 1.4-5.0 for the others).
//   - Buy: once armed, when the close has bounced 5 bps off the lowest close
//     of the last 5 bars, buy $100 per bar, up to 5 buys ($500, the 50% weight
//     cap) per arming. Small slices keep each fill's price impact near 1 bp.
//     The arm clears when the 5-minute return recovers above -5 bps.
//   - Sell: in $100 slices, one per bar, when the position has been held
//     75 bars or the close is 200 bps under the position's average cost.
//     The stop never fired on the dev window; it is insurance for the race.
//   - Flat otherwise: no position, no orders. The bot never shorts, never
//     uses leverage, never reads the clock, the environment or any
//     randomness: every decision is a pure function of the bars it has been
//     sent, so two runs on the same data send the same orders.
//
// Dev-window grade (kit grade-local, process driver, 2026-12-02): net PnL
// +$12.674 on the $1,000 start, 46 trades (win rate 0.714), maximum drawdown
// 0.00867; +$8.25 at 2x fees; two executions reproduced byte for byte
// (action_log_sha256 38aa6bb2078ec1aae555fdbdd2ca6bd260f6d6a382655cfd1e9f2d5dfe96fdac,
// stable across re-grades; result_sha256 moves with doc edits, so it is not
// recorded here).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Symbol = (typeof SYMBOLS)[number];
/** A 5-minute return at or below this many bps arms the buy signal. */
const DROP_BPS: Record<Symbol, number> = { NVDAX: -60, QQQX: -25, SPYX: -25, TSLAX: -25 };
/** The arm clears once the 5-minute return recovers above this many bps. */
const DISARM_BPS = -5;
/** The close must have bounced this many bps off the lowest close of the last 5 bars. */
const CONFIRM_BPS = 5;
/** One buy, in quote units: $100, the minimum notional. */
const BUY_SLICE = 100_000_000n;
/** The biggest position per asset, in quote units: $500, the 50% weight cap. */
const MAX_POSITION = 500_000_000n;
/** Buys allowed per arming. */
const BUYS_PER_ARM = 5;
/** One sell, in quote units: $100. */
const SELL_SLICE = 100_000_000n;
/** The stop, in bps below average cost. */
const STOP_BPS = 200;
/** The longest a position is held, in bars. */
const MAX_HOLD_BARS = 75;
/** The slippage cap on every order, in bps past the latest close. */
const MAX_SLIPPAGE_BPS = 100;

/** Every close seen so far per asset, in arrival order (price scale 1e7). */
const closes: Record<Symbol, number[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
/** Whether the asset's dip signal is armed. */
const armed: Record<Symbol, boolean> = { NVDAX: false, QQQX: false, SPYX: false, TSLAX: false };
/** Buys sent on the current arming. */
const buysDone: Record<Symbol, number> = { NVDAX: 0, QQQX: 0, SPYX: 0, TSLAX: 0 };
/** Bars since the current position opened; reset whenever a buy goes out. */
const heldBars: Record<Symbol, number> = { NVDAX: 0, QQQX: 0, SPYX: 0, TSLAX: 0 };

/** The 5-minute return in bps, or null until 6 closes have arrived. */
function ret5Bps(sym: Symbol): number | null {
  const c = closes[sym];
  if (c.length < 6) return null;
  const now = c[c.length - 1];
  const then = c[c.length - 6];
  return ((now - then) / then) * 10_000;
}

/** The position's average cost as a price (same scale as a bar close), or null when flat. */
function avgCostPrice(state: BarsState, sym: Symbol): number | null {
  const held = state.positions.get(sym);
  if (held === undefined || held.qty === 0n) return null;
  // cost is in raw quote units; price = cost * 10^(qty_scale + price_scale - quote_scale) / qty.
  const symInfo = state.symbols.get(sym);
  if (symInfo === undefined) return null;
  const factor = 10n ** BigInt(symInfo.qty_scale + symInfo.price_scale - state.hello.capital.quote_scale);
  return (Number(held.cost) * Number(factor)) / Number(held.qty);
}

/** The base quantity that `usdQuoteUnits` buys at `price`, rounded up so the slice is never short. */
function qtyForValue(state: BarsState, sym: Symbol, usdQuoteUnits: bigint, price: bigint): bigint {
  const symInfo = state.symbols.get(sym);
  if (symInfo === undefined) return 0n;
  const factor = 10n ** BigInt(symInfo.qty_scale + symInfo.price_scale - state.hello.capital.quote_scale);
  // qty = usd * 10^(qty_scale + price_scale - quote_scale) / price, rounded up.
  return (usdQuoteUnits * factor + price - 1n) / price;
}

/** A buy order while the dip signal holds, or null when there is nothing to buy. */
function entryOrder(state: BarsState, sym: Symbol): BuyInput | null {
  if (!armed[sym] || buysDone[sym] >= BUYS_PER_ARM) return null;
  const c = closes[sym];
  if (c.length < 5) return null;
  let lo = Infinity;
  for (let i = c.length - 5; i < c.length; i++) if (c[i] < lo) lo = c[i];
  if (c[c.length - 1] < lo * (1 + CONFIRM_BPS / 10_000)) return null;
  const held = state.positions.get(sym);
  const heldQty = held === undefined ? 0n : held.qty;
  const posValue = heldQty === 0n ? 0n : state.value(sym, heldQty);
  if (posValue >= MAX_POSITION || state.cash < BUY_SLICE) return null;
  let slice = BUY_SLICE;
  const room = MAX_POSITION - posValue;
  if (slice > room) slice = room;
  if (slice > state.cash) slice = state.cash;
  const weightRoom = state.weightRoom(sym);
  if (slice > weightRoom) slice = weightRoom;
  if (slice < BUY_SLICE) return null;
  return { side: 'buy', symbol: sym, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

/** A sell order when the hold limit or the stop fires; null otherwise. */
function exitOrder(state: BarsState, sym: Symbol): SellInput | null {
  const held = state.positions.get(sym);
  const heldQty = held === undefined ? 0n : held.qty;
  if (heldQty === 0n) return null;
  const avg = avgCostPrice(state, sym);
  const close = state.close(sym);
  if (avg === null || close === null) return null;
  const closeNum = Number(close);
  let sell = false;
  if (heldBars[sym] >= MAX_HOLD_BARS) sell = true;
  if (!sell && closeNum <= avg * (1 - STOP_BPS / 10_000)) sell = true;
  if (!sell) return null;
  let qty = qtyForValue(state, sym, SELL_SLICE, close);
  if (qty > heldQty) qty = heldQty;
  return { side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if ((SYMBOLS as readonly string[]).includes(bar.symbol)) {
        closes[bar.symbol as Symbol].push(Number(bar.c));
      }
    }
    if (state.warmingUp) return [];

    const orders: (BuyInput | SellInput)[] = [];
    for (const sym of SYMBOLS) {
      const held = state.positions.get(sym);
      const heldQty = held === undefined ? 0n : held.qty;
      if (heldQty === 0n) {
        heldBars[sym] = 0;
      } else {
        heldBars[sym] += 1;
      }

      // Update the arm from the 5-minute return.
      const r5 = ret5Bps(sym);
      if (r5 !== null) {
        if (r5 <= DROP_BPS[sym]) armed[sym] = true;
        else if (r5 > DISARM_BPS) {
          armed[sym] = false;
          buysDone[sym] = 0;
        }
      }

      // Buy first: while the dip signal holds, a buy slice goes out and the
      // exit is skipped for this asset this bar.
      const buy = entryOrder(state, sym);
      if (buy !== null) {
        heldBars[sym] = 0;
        buysDone[sym] += 1;
        orders.push(buy);
        continue;
      }

      const sell = exitOrder(state, sym);
      if (sell !== null) orders.push(sell);
    }
    return orders;
  },
});

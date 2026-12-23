// Dip-rotation bot for hourly Solana bars (agent-fun/bars-replay/v1).
//
// Idea, chosen by parameter search on the published dev window (136 hourly
// bars, 7 symbols) and checked on every rolling 72-hour sub-window of it
// (the final window is 72 hours): sharp 8-hour drops in these tokens tended
// to partly revert over the following hours, while chasing 8-hour momentum
// and frequent EMA rotation both lost heavily after the 1-bar fill latency
// and 10bps fee + 5bps slippage. So the bot is a patient dip buyer:
//
//   * Every 8 bars (first at bar 8) it ranks the universe by trailing
//     8-bar return and targets the up-to-4 worst performers whose 8-bar
//     return is below -1.5%, at 25% of equity each (the weight cap).
//     Positions no longer targeted are sold; because a sell's proceeds
//     cannot fund a buy in the same reply, replacement buys go out on the
//     next bar. Kept positions are not resized.
//   * Between rebalances, a position up more than 3.5% from the close at
//     which its buy was decided is sold (take-profit): in the dev search
//     this banked reversions before they faded and roughly halved the
//     drawdown versus holding to the next rotation.
//   * If no dip qualifies at a rebalance and at least 24 bars of history
//     exist, a small probe sleeve buys the top-2 symbols by 24-bar return
//     (only if positive) at 2% of equity each. This keeps the bot active
//     in a smooth rally where dips never trigger (the guardrail needs at
//     least 8 trades) without letting momentum sizing dominate: larger
//     probe weights tested worse on the dev window.
//   * Otherwise it holds cash. Cash is the position that beats
//     buy-and-hold in a falling window, and the dip entries are what let
//     it participate after sell-offs instead of from the first bar.
//
//   * Fresh-bar guard: a symbol with no bar in the current batch has only a
//     stale latest close, so it is excluded from rankings, buys and the
//     take-profit check that bar (its history slot is null, not the stale
//     close repeated) instead of letting an old price fake a dip, a probe
//     leader or a profit. Rotation sells still go out: exiting a position
//     that no longer qualifies should not wait for its next bar.
//   * Bad-data guard: a non-positive close at either end of a trailing
//     return makes that return null rather than a fake -100% dip, and
//     ranking ties break by symbol name, so decisions do not depend on
//     the order the harness lists the universe in.
//
// Deterministic: no clock, environment or randomness; decisions depend only
// on the bars and account state the harness sends. Orders cap slippage at
// 400bps from the latest close so a gap at the fill open cannot force a
// fill far from the price the signal was computed on.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 8; // bars for the dip signal
const REBALANCE_EVERY = 8; // bars between rotations
const DIP_THRESHOLD = -0.015; // 8-bar return must be below this
const MAX_DIP_POSITIONS = 4;
const DIP_WEIGHT_BPS = 2500n; // 25% of equity, the harness weight cap
const TAKE_PROFIT = 0.035; // sell a position up this much from decision close
const PROBE_LOOKBACK = 24;
const PROBE_TOP = 2;
const PROBE_WEIGHT_BPS = 200n; // 2% of equity each
const MAX_SLIPPAGE_BPS = 400;

/** Latest close per symbol as of every batch so far (null before its first bar), by seq. */
const history = new Map<string, (bigint | null)[]>();
/** Close at which each held position's buy was decided, for the take-profit check. */
const entryClose = new Map<string, bigint>();
/** Target weights (bps of equity) to buy on this bar, chosen on the previous bar after sells. */
let pendingBuys: Map<string, bigint> | null = null;
let nextRebalance = LOOKBACK;

/** Trailing return over `bars` ending at the current batch, or null without both closes. */
function trailingReturn(symbol: string, bars: number, seq: number): number | null {
  const closes = history.get(symbol);
  if (!closes) return null;
  const now = closes[seq];
  const then = closes[seq - bars];
  // A non-positive close at either end is bad data, not a signal: a zero
  // current close would otherwise rank as a -100% "dip" and be bought.
  if (now === null || now === undefined || then === null || then === undefined || now <= 0n || then <= 0n) return null;
  return Number(now) / Number(then) - 1;
}

/** Buy orders for target symbols not already held, sized by weight, capped by cash and weight room. */
function buyOrders(state: BarsState, target: Map<string, bigint>, fresh: ReadonlySet<string>): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const wanted = [...target].filter(([symbol]) => fresh.has(symbol) && !state.positions.has(symbol) && state.close(symbol) !== null);
  if (wanted.length === 0) return [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const [symbol, weightBps] of wanted) {
    const byWeight = (weightBps * state.equity) / BPS;
    const room = state.weightRoom(symbol);
    // Reserve an equal share of the remaining cash for the buys still to come.
    const cashShare = cashLeft / BigInt(wanted.length - orders.length);
    let spend = byWeight < room ? byWeight : room;
    if (spend > cashShare) spend = cashShare;
    if (spend < minNotional) continue;
    cashLeft -= spend;
    const close = state.close(symbol);
    if (close !== null) entryClose.set(symbol, close);
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }
  return orders;
}

await runBars({
  onHello(state) {
    // With a warm-up, the first tradable bar can already use its history;
    // without one, the first rotation needs LOOKBACK bars of closes.
    nextRebalance = state.warmupBars > LOOKBACK ? state.warmupBars : LOOKBACK;
  },
  onBatch(state, batch) {
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(fresh.has(symbol) ? state.close(symbol) : null);
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];

    // Replacement buys chosen on the previous bar, whose sells have now filled.
    if (pendingBuys !== null) {
      const target = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, target, fresh);
    }

    if (batch.seq >= nextRebalance) {
      nextRebalance = batch.seq + REBALANCE_EVERY;
      const ranked = state.hello.symbols
        .map((s) => s.symbol)
        .filter((symbol) => fresh.has(symbol))
        .map((symbol) => ({ symbol, ret: trailingReturn(symbol, LOOKBACK, batch.seq) }))
        .filter((x): x is { symbol: string; ret: number } => x.ret !== null)
        // Tie-break by symbol so equal returns rank the same whatever
        // order the harness lists the universe in.
        .sort((a, b) => a.ret - b.ret || (a.symbol < b.symbol ? -1 : 1));
      const target = new Map<string, bigint>();
      for (const { symbol, ret } of ranked.slice(0, MAX_DIP_POSITIONS)) {
        if (ret < DIP_THRESHOLD) target.set(symbol, DIP_WEIGHT_BPS);
      }
      if (target.size === 0 && batch.seq >= PROBE_LOOKBACK) {
        const leaders = state.hello.symbols
          .map((s) => s.symbol)
          .filter((symbol) => fresh.has(symbol))
          .map((symbol) => ({ symbol, ret: trailingReturn(symbol, PROBE_LOOKBACK, batch.seq) }))
          .filter((x): x is { symbol: string; ret: number } => x.ret !== null && x.ret > 0)
          .sort((a, b) => b.ret - a.ret || (a.symbol < b.symbol ? -1 : 1));
        for (const { symbol } of leaders.slice(0, PROBE_TOP)) target.set(symbol, PROBE_WEIGHT_BPS);
      }
      const sells: OrderInput[] = [...state.positions]
        .filter(([symbol]) => !target.has(symbol))
        .map(([symbol, p]) => {
          entryClose.delete(symbol);
          return { side: 'sell' as const, symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
        });
      if (sells.length > 0) {
        pendingBuys = target;
        return sells;
      }
      return buyOrders(state, target, fresh);
    }

    // Take-profit between rotations.
    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      if (!fresh.has(symbol)) continue;
      const entry = entryClose.get(symbol);
      const close = state.close(symbol);
      if (entry === undefined || close === null || entry === 0n) continue;
      if (Number(close) / Number(entry) - 1 > TAKE_PROFIT) {
        entryClose.delete(symbol);
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
    return exits;
  },
});

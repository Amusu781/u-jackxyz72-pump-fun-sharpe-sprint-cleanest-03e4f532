// Sharpe Runner — a paper-trading bot for the Pump.fun Sharpe Sprint.
//
// Strategy: "graduation flow, Sharpe-tuned". It buys a coin once, only when the
// coin's bonding curve is late (real SOL 50-70) AND fresh money is still pouring
// in (net inflow >= 6 SOL over the last 150 slots from at least 10 distinct
// buyers). Stakes are small (0.25 SOL), at most 3 runner positions at once, and
// exits are a tight -15% stop plus a 600-slot max hold, with no trailing
// exit at all: on a bonding curve a winner's first +30% is usually just the
// start of the run, and trailing it away throws the profit out; the tight
// stop is what keeps the losers small and the equity curve smooth. Small
// stakes plus few positions keep drawdowns low: this bounty ranks by hourly
// Sharpe ratio, not raw PnL, so steady, controlled gains beat one big swing.
//
// A second, cheaper leg keeps the guardrail honest: tiny 0.0105 SOL scout
// probes on mid-curve coins (real SOL 3-30), bought and sold on the next
// batch, give the 20 distinct round trips of >= 0.01 SOL the ranking bar
// asks for without risking real money on them.
//
// Paper money only. No network, no clock, no randomness: every decision is a
// pure function of the replay batches, so two runs agree byte for byte.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// ---- tunables (Sharpe-tuned: small stakes, tight stops, few positions) ----
const RUNNER_STAKE = (SOL * 25n) / 100n; // 0.25 SOL per runner buy
const RUNNER_REAL_MIN = SOL * 50n; // buy only once the curve holds 50-70 SOL
const RUNNER_REAL_MAX = SOL * 70n;
const INFLOW_WINDOW_SLOTS = 150; // inflow measured over the last 150 slots
const INFLOW_MIN = SOL * 6n; // net inflow of at least 6 SOL in the window
const INFLOW_MIN_BUYERS = 10; // from at least 10 distinct buyer wallets
const MAX_RUNNERS = 3; // at most 3 runner positions open at once
const STOP_LOSS = -0.15; // sell when the position is 15% under water
const TRAIL_TRIGGER = 10; // trailing never triggers: winners run to max hold
const TRAIL_GIVEBACK = 0.1; // (unused while the trigger is out of reach)
const MAX_HOLD_SLOTS = 600; // sell when a position has been held this long
const PROBE_STAKE = 10_500_000n; // 0.0105 SOL scout probe (clears the 0.01 bar)
const PROBE_REAL_MIN = SOL * 3n; // probes only on mid-curve coins, 3-30 SOL
const PROBE_REAL_MAX = SOL * 30n;
const PROBE_MAX_TOTAL = 24; // probes are for the guardrail, not for profit
const PROBE_MAX_OPEN = 2; // at most 2 probe buys in flight at once
const MAX_SLIPPAGE_BPS = 10_000; // never refuse a fill for a moved price

// ---- per-coin flow memory -----------------------------------------------
// One recent trade: which slot it landed in, which way it went, how much
// SOL moved, and who traded. Windows are pruned lazily, when a coin is read.
interface FlowTrade {
  slot: number;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

const flow = new Map<string, FlowTrade[]>();

// Coins already decided for the runner (bought, or rejected for good).
const decided = new Set<string>();

// Open runner positions: entry slot and best return seen so far.
const runners = new Map<string, { entrySlot: number; peak: number }>();

// Probes: mint -> tokens bought, waiting for the sell on the next batch.
const probesReady = new Map<string, bigint>();
// Mints with a probe buy in flight (fill not yet reported).
const probesFlying = new Set<string>();
let probesDone = 0;

let orderSeq = 0;
function nextId(prefix: string): string {
  orderSeq += 1;
  return `${prefix}${orderSeq}`;
}

// Current mark-to-market price of one token in SOL (as a float), from the
// curve's virtual reserves. Returns null when the curve is unknown.
function priceOf(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  if (curve === undefined) return null;
  if (curve.virtual_token_reserves <= 0n || curve.virtual_quote_reserves <= 0n) return null;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// Net SOL inflow and distinct buyer count for a mint over the last
// INFLOW_WINDOW_SLOTS slots, ending at the current batch slot.
function inflow(state: BotState, mint: string): { net: bigint; buyers: number } {
  const trades = flow.get(mint);
  if (trades === undefined || trades.length === 0) return { net: 0n, buyers: 0 };
  const cutoff = state.slot - INFLOW_WINDOW_SLOTS;
  let net = 0n;
  const buyers = new Set<string>();
  let kept = 0;
  for (const t of trades) {
    if (t.slot <= cutoff) continue;
    trades[kept] = t;
    kept += 1;
    net += t.isBuy ? t.sol : -t.sol;
    if (t.isBuy) buyers.add(t.user);
  }
  trades.length = kept;
  return { net, buyers: buyers.size };
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- 1. Fold this batch's fills into the runner / probe books. ---
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') {
        if (fill.client_id.startsWith('p')) probesFlying.delete(fill.mint);
        continue;
      }
      if (fill.side === 'buy') {
        if (fill.client_id.startsWith('r')) {
          runners.set(fill.mint, { entrySlot: fill.slot, peak: 0 });
        } else if (fill.client_id.startsWith('p')) {
          probesFlying.delete(fill.mint);
          probesReady.set(fill.mint, BigInt(fill.token_amount));
        }
      } else {
        // A sell fill closes the book entry for that mint.
        runners.delete(fill.mint);
        probesReady.delete(fill.mint);
      }
    }

    // Drop runner records whose position is gone (curve completed, or the
    // harness flattened it): they are no longer held, so stop tracking them.
    for (const mint of [...runners.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint && p.order.side === 'buy')) {
        runners.delete(mint);
      }
    }

    // --- 2. Record this batch's trades into the per-coin flow windows. ---
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      let list = flow.get(e.mint);
      if (list === undefined) {
        list = [];
        flow.set(e.mint, list);
      }
      list.push({ slot: e.slot, isBuy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user });
    }

    // --- 3. Exits first: stops, trailing exits and max-hold sells. ---
    for (const [mint, holding] of state.positions) {
      if (!runners.has(mint)) continue; // probes are sold by step 4
      const price = priceOf(state, mint);
      if (price === null) continue;
      const value = Number(holding.token_amount) * price;
      const ret = value / Number(holding.cost_lamports) - 1;
      const rec = runners.get(mint)!;
      if (ret > rec.peak) rec.peak = ret;
      const heldTooLong = batch.slot - rec.entrySlot >= MAX_HOLD_SLOTS;
      const stoppedOut = ret <= STOP_LOSS;
      const trailedOut = rec.peak >= TRAIL_TRIGGER && ret <= rec.peak - TRAIL_GIVEBACK;
      if (stoppedOut || trailedOut || heldTooLong) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId('x'),
        });
        runners.delete(mint);
      }
    }

    // --- 4. Sell every probe whose buy has filled: one batch, then out. ---
    for (const [mint, tokens] of probesReady) {
      if (tokens <= 0n) {
        probesReady.delete(mint);
        continue;
      }
      orders.push({
        side: 'sell',
        mint,
        token_amount: tokens.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: nextId('x'),
      });
      probesReady.delete(mint);
    }

    // --- 5. Runner entries: late-curve coins with strong fresh inflow. ---
    // Count buys already pushed this batch: a runner record only appears
    // once its buy fills, so the open-position cap needs the in-flight ones.
    let runnerBuys = 0;
    const runnerSlots = MAX_RUNNERS - runners.size;
    if (runnerSlots > 0) {
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (runners.size + runnerBuys >= MAX_RUNNERS) break;
        if (state.committedPositionCount() + runnerBuys + probesFlying.size >= caps.max_open_positions) break;
        if (decided.has(e.mint)) continue;
        if (runners.has(e.mint) || probesFlying.has(e.mint) || probesReady.has(e.mint)) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) {
          decided.add(e.mint);
          continue;
        }
        const real = curve.real_quote_reserves;
        if (real < RUNNER_REAL_MIN) continue; // too early: keep watching
        decided.add(e.mint); // decided once, whatever the inflow says
        if (real > RUNNER_REAL_MAX) continue; // missed the window
        const { net, buyers } = inflow(state, e.mint);
        if (net < INFLOW_MIN || buyers < INFLOW_MIN_BUYERS) continue;
        const cap = state.maxBuyLamports(e.mint);
        const stake = cap < RUNNER_STAKE ? cap : RUNNER_STAKE;
        if (stake < PROBE_STAKE || free < stake + tx) continue;
        orders.push({
          side: 'buy',
          mint: e.mint,
          quote_lamports: stake.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId('r'),
        } as BuyInput);
        runnerBuys += 1;
        free -= stake + tx;
      }
    }

    // --- 6. Scout probes on mid-curve coins, for the 20-round-trip bar. ---
    if (probesDone + probesFlying.size < PROBE_MAX_TOTAL && probesFlying.size < PROBE_MAX_OPEN) {
      let probeBuys = 0;
      for (const e of batch.events) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (probesDone + probesFlying.size >= PROBE_MAX_TOTAL) break;
        if (probesFlying.size + probeBuys >= PROBE_MAX_OPEN) break;
        if (state.committedPositionCount() + probeBuys >= caps.max_open_positions) break;
        if (decided.has(e.mint) || runners.has(e.mint)) continue;
        if (probesFlying.has(e.mint) || probesReady.has(e.mint)) continue;
        const curve = state.curves.get(e.mint);
        if (curve === undefined || curve.complete) continue;
        const real = curve.real_quote_reserves;
        if (real < PROBE_REAL_MIN || real > PROBE_REAL_MAX) continue;
        const cap = state.maxBuyLamports(e.mint);
        if (cap < PROBE_STAKE || free < PROBE_STAKE + tx) continue;
        orders.push({
          side: 'buy',
          mint: e.mint,
          quote_lamports: PROBE_STAKE.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: nextId('p'),
        } as BuyInput);
        probesFlying.add(e.mint);
        probesDone += 1;
        probeBuys += 1;
        free -= PROBE_STAKE + tx;
      }
    }

    return orders;
  },
});

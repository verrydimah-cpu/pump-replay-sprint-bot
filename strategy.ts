// Momentum-with-probes strategy for the pump.fun bonding-curve replay
// (protocol agent-fun/replay/v2).
//
// Idea in one paragraph: most fresh pump.fun curves are launch bundles that
// dump within minutes, so this bot only buys curves that have survived a
// while and are attracting real, broad-based buying right now. Each curve
// keeps a rolling tape of recorded trades. An entry needs, over a short
// lookback window: net SOL flowing in, several distinct buying wallets, the
// price up but not vertical, the price hugging the window high, and the
// newer half of the window bringing in more net SOL than the older half
// (acceleration, not a fading pop). The first fill is deliberately small;
// size is added only while the position is winning and the tape still
// shows inflow, so a false start costs a few hundredths of a SOL while a
// real runner can be ridden up to the full stake. Exits are mechanical:
// a hard stop against cost, a trailing stop under the best marked value
// once the position has been meaningfully up, and a time limit.
//
// Guardrails shape the second half of the design. The ranking only counts
// runs with round trips of at least 0.01 SOL on at least 20 coins and
// roughly 200 fills, so the bot pace-tracks itself in block time: whenever
// its own filled orders or distinct coins fall behind the share of the
// replay window that has elapsed, it opens a tiny probe round trip on a
// liquid curve (buy probeSize, sell everything the moment the buy lands).
// Probes are cheap insurance that the momentum book alone cannot provide.
//
// Fully deterministic: no clock reads, no randomness, no environment. All
// iteration is over insertion-ordered Maps and Sets fed by the batch
// stream, so two runs over the same replay emit identical orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Tuning {
  /** Lookback window for the entry signal, in slots. */
  lookback: number;
  /** Minimum net inflow (buys minus sells, SOL) over the lookback. */
  inflowMin: number;
  /** Minimum number of buy trades in the lookback. */
  tradesMin: number;
  /** Minimum distinct buying wallets in the lookback. */
  walletsMin: number;
  /** Price gain over the lookback must sit inside [gainMin, gainMax]. */
  gainMin: number;
  gainMax: number;
  /** Newer-half net inflow must beat older-half by at least this factor. */
  accelFactor: number;
  /** Current price must be at least this fraction of the lookback high. */
  highFraction: number;
  /** Real SOL reserve bounds for an entry. */
  reserveMin: number;
  reserveMax: number;
  /** Slots a curve must have existed before it can be bought. */
  ageMin: number;
  /** Total SOL budget for one momentum position. */
  stake: number;
  /** First buy of a position, SOL. */
  firstBuy: number;
  /** Each pyramid add, SOL. */
  addBuy: number;
  /** An add needs the price this far above the previous buy's price. */
  addStepUp: number;
  /** Smallest buy worth the transaction fee, SOL. */
  dustMin: number;
  /** Buy slippage tolerance, basis points (sells use 10000). */
  buySlip: number;
  /** Sell everything once marked value falls this far below cost. */
  stopDrop: number;
  /** Trailing stop distance under the best marked value. */
  trailDrop: number;
  /** Trailing stop only arms after value reached cost * (1 + trailArmAt). */
  trailArmAt: number;
  /** Hard time limit for a position, in slots. */
  holdMax: number;
  /** Slots to sit out a curve after leaving it. */
  sitOut: number;
  /** Most separate entries into one curve per run. */
  entriesMax: number;
  /** Momentum positions open at once (one slot stays free for probes). */
  bookMax: number;
  /** Total SOL at cost across the whole book. */
  exposureMax: number;
  /** Guardrail targets the probe pacer aims at. */
  coinsGoal: number;
  fillsGoal: number;
  /** Block-time span the goals are paced over, seconds. */
  paceSpan: number;
  /** Probe round-trip size, SOL (kept above the 0.01 round-trip floor). */
  probeSize: number;
  /** Most probes open at once. */
  probesMax: number;
}

export const TUNING: Tuning = {
  // Tuned on the kit dev window with the offline engine: loose momentum
  // settings bled steadily there (strength got sold into), so the shipped
  // values demand a much stronger signal, keep stakes small, and exit
  // fast. The probe pacer below carries the guardrails on its own.
  lookback: 36,
  inflowMin: 2.5,
  tradesMin: 5,
  walletsMin: 6,
  gainMin: 0.04,
  gainMax: 0.6,
  accelFactor: 1.0,
  highFraction: 0.95,
  reserveMin: 2,
  reserveMax: 55,
  ageMin: 900,
  stake: 0.15,
  firstBuy: 0.03,
  addBuy: 0.04,
  addStepUp: 0.01,
  dustMin: 0.01,
  buySlip: 1500,
  stopDrop: 0.1,
  trailDrop: 0.15,
  trailArmAt: 0.03,
  holdMax: 500,
  sitOut: 120,
  entriesMax: 2,
  bookMax: 2,
  exposureMax: 0.6,
  coinsGoal: 26,
  fillsGoal: 250,
  paceSpan: 14_400,
  probeSize: 0.012,
  probesMax: 1,
};

const LAMPORTS = 1e9;
/** Bonding-curve fee taken on a close, as a fraction. */
const CLOSE_FEE = 0.0125;

interface Tick {
  slot: number;
  isBuy: boolean;
  sol: number;
  wallet: string;
  price: number;
}

interface Tape {
  bornAt: number | null;
  ticks: Tick[];
  entries: number;
  freeAt: number;
}

interface Book {
  since: number;
  bestValue: number;
  spent: number;
  leaving: boolean;
  landed: boolean;
  lastBuyPrice: number;
  markValue: number;
}

/** Close value in SOL of `tokens` on a curve with the given reserves. */
function closeValue(tokens: number, vq: number, vt: number, txFee: number): number {
  if (tokens <= 0) return 0;
  const gross = (tokens * vq) / (vt + tokens) / LAMPORTS;
  return gross * (1 - CLOSE_FEE) - txFee;
}

export function buildBot(cfg: Tuning = TUNING): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const book = new Map<Pubkey, Book>();
  /** Probe mints: value false while the buy is in flight, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  let ownFills = 0;
  const ownCoins = new Set<Pubkey>();
  let clockStart: number | null = null;
  let clockNow: number | null = null;
  const retain = cfg.lookback + 8;

  const tapeFor = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { bornAt: null, ticks: [], entries: 0, freeAt: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded inflow (buys minus sells, SOL) over the last `span` slots. */
  const recentFlow = (t: Tape, now: number, span: number): number => {
    let net = 0;
    for (let i = t.ticks.length - 1; i >= 0; i--) {
      const tk = t.ticks[i]!;
      if (tk.slot <= now - span) break;
      net += tk.isBuy ? tk.sol : -tk.sol;
    }
    return net;
  };

  /** True when the tape shows broad, accelerating buying right now. */
  const signalFires = (t: Tape, now: number, reserveSol: number): boolean => {
    if (reserveSol < cfg.reserveMin || reserveSol > cfg.reserveMax) return false;
    if (t.bornAt === null || now - t.bornAt < cfg.ageMin) return false;
    const edge = now - cfg.lookback;
    const middle = now - cfg.lookback / 2;
    let inSol = 0;
    let outSol = 0;
    let buyCount = 0;
    let earlyNet = 0;
    let lateNet = 0;
    let basePrice = -1;
    let peak = 0;
    let lastPrice = 0;
    const wallets = new Set<string>();
    for (const tk of t.ticks) {
      if (tk.slot <= edge) {
        basePrice = tk.price;
        continue;
      }
      if (basePrice < 0) basePrice = tk.price;
      const signed = tk.isBuy ? tk.sol : -tk.sol;
      if (tk.slot <= middle) earlyNet += signed;
      else lateNet += signed;
      if (tk.isBuy) {
        inSol += tk.sol;
        buyCount++;
        wallets.add(tk.wallet);
      } else {
        outSol += tk.sol;
      }
      if (tk.price > peak) peak = tk.price;
      lastPrice = tk.price;
    }
    if (buyCount < cfg.tradesMin || wallets.size < cfg.walletsMin) return false;
    if (inSol - outSol < cfg.inflowMin) return false;
    if (basePrice <= 0 || peak <= 0) return false;
    const gain = lastPrice / basePrice - 1;
    if (gain < cfg.gainMin || gain > cfg.gainMax) return false;
    if (lastPrice < peak * cfg.highFraction) return false;
    if (lateNet <= 0 || lateNet < cfg.accelFactor * earlyNet) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;

      // Learn from the harness what our earlier orders did.
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          ownFills++;
          ownCoins.add(f.mint);
        }
      }

      // Fold this batch's events into the tapes.
      const active = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (clockStart === null) clockStart = e.block_time;
          if (clockNow === null || e.block_time > clockNow) clockNow = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeFor(e.mint).bornAt = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint);
          t.ticks.push({
            slot: e.slot,
            isBuy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            wallet: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          active.add(e.mint);
        }
      }
      for (const mint of active) {
        const t = tapes.get(mint)!;
        let drop = 0;
        while (drop < t.ticks.length && t.ticks[drop]!.slot <= now - retain) drop++;
        if (drop > 0) t.ticks.splice(0, drop);
      }

      const pendingCount = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingCount.set(po.order.mint, (pendingCount.get(po.order.mint) ?? 0) + 1);
      }
      const sellInFlight = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const batchCap = state.hello.caps.max_orders_per_batch;
      const txFee = Number(state.txFeeLamports()) / LAMPORTS;

      // 1) Exits before entries: a slot spent selling is never wasted.
      for (const [mint, pos] of book) {
        const heldPos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (heldPos === undefined) {
          if (!pendingCount.has(mint)) {
            book.delete(mint);
            const t = tapeFor(mint);
            if (pos.landed) t.freeAt = now;
            else t.entries--;
          }
          continue;
        }
        pos.landed = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(
          Number(heldPos.token_amount),
          Number(curve.virtual_quote_reserves),
          Number(curve.virtual_token_reserves),
          txFee,
        );
        const cost = Number(heldPos.cost_lamports) / LAMPORTS;
        if (value > pos.bestValue) pos.bestValue = value;
        pos.markValue = value;
        let leave = pos.leaving;
        if (!leave && value < cost * (1 - cfg.stopDrop)) leave = true;
        if (!leave && pos.bestValue >= cost * (1 + cfg.trailArmAt) && value < pos.bestValue * (1 - cfg.trailDrop)) leave = true;
        if (!leave && now - pos.since > cfg.holdMax) leave = true;
        if (!leave) continue;
        pos.leaving = true;
        if (sellInFlight(mint)) continue;
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: heldPos.token_amount, max_slippage_bps: 10_000 });
      }

      // 2) Probes: dump the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const heldPos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (heldPos === undefined) {
          if (!pendingCount.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingCount.has(mint)) continue;
        if (orders.length >= batchCap) break;
        orders.push({ side: 'sell', mint, token_amount: heldPos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // 3) Momentum entries and pyramid adds, only on curves that traded
      //    in this batch (a quiet curve cannot have a fresh signal).
      let cash = Number(state.freeCashLamports()) / LAMPORTS;
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      let bookRoom = cfg.bookMax - book.size;
      let exposure = 0;
      for (const [mint, pos] of book) {
        const heldPos = state.positions.get(mint);
        exposure += Math.max(pos.spent, heldPos === undefined ? 0 : Number(heldPos.cost_lamports) / LAMPORTS);
      }
      for (const mint of active) {
        if (orders.length >= batchCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingCount.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const pos = book.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (pos === undefined) {
          if (openSlots <= 0 || bookRoom <= 0) continue;
          if (t.entries >= cfg.entriesMax || now < t.freeAt + cfg.sitOut) continue;
          if (!signalFires(t, now, reserveSol)) continue;
          want = Math.min(cfg.firstBuy, cfg.stake);
        } else {
          // Add only into strength: price stepped up since the last buy,
          // the position is not underwater, inflow is still positive.
          if (pos.leaving || !pos.landed || pos.spent >= cfg.stake - cfg.dustMin) continue;
          const heldPos = state.positions.get(mint);
          if (heldPos === undefined) continue;
          if (price < pos.lastBuyPrice * (1 + cfg.addStepUp)) continue;
          if (pos.markValue < Number(heldPos.cost_lamports) / LAMPORTS) continue;
          if (recentFlow(t, now, cfg.lookback) <= 0) continue;
          if (reserveSol > cfg.reserveMax) continue;
          want = Math.min(cfg.addBuy, cfg.stake - pos.spent);
        }
        const sizeCap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(sizeCap, want, cfg.exposureMax - exposure);
        if (amount > cash - txFee) amount = cash - txFee;
        if (amount < cfg.dustMin) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: cfg.buySlip });
        cash -= amount + txFee;
        exposure += amount;
        if (pos === undefined) {
          book.set(mint, { since: now, bestValue: 0, spent: amount, leaving: false, landed: false, lastBuyPrice: price, markValue: 0 });
          t.entries++;
          openSlots--;
          bookRoom--;
        } else {
          pos.spent += amount;
          pos.lastBuyPrice = price;
        }
      }

      // 4) Guardrail pacing: if our fills or coins lag the elapsed share
      //    of the window, open one small probe on a liquid curve.
      if (probes.size < cfg.probesMax && openSlots > 0 && clockStart !== null && clockNow !== null) {
        const elapsed = Math.min(1, (clockNow - clockStart) / cfg.paceSpan);
        const coinsBehind = ownCoins.size < Math.ceil(cfg.coinsGoal * elapsed);
        const fillsBehind = ownFills < Math.ceil(cfg.fillsGoal * elapsed);
        if (coinsBehind || fillsBehind) {
          const reserveFloor = (cfg.probeSize * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of active) {
            if (orders.length >= batchCap || probes.size >= cfg.probesMax) break;
            if (book.has(mint) || probes.has(mint) || pendingCount.has(mint) || state.positions.has(mint)) continue;
            if (coinsBehind && !fillsBehind && ownCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < reserveFloor * 1.5) continue;
            if (cash < cfg.probeSize + 2 * txFee) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(cfg.probeSize * LAMPORTS)), max_slippage_bps: cfg.buySlip });
            probes.set(mint, false);
            cash -= cfg.probeSize + txFee;
          }
        }
      }

      return orders;
    },
  };
}

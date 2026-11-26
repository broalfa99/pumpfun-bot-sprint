// Second Wind: bounce-after-pullback bot for the pump.fun bonding-curve replay.
//
// Idea: most pump.fun curves spike, then retrace hard as early buyers take profit.
// Chasing the spike (momentum) buys the top; buying the falling knife (plain dip)
// catches the slide. This bot buys neither: it waits for a seasoned curve that
// pulled back a long way from its trailing high AND has already turned — the price
// bounced a few percent off its pullback low and buy flow is coming back in. One
// fixed-size buy per entry, no adds, no pyramid: a false turn costs one small
// stake, a real second wind pays a fixed take-profit. Exits are a take-profit, a
// tight stop, a hold limit, or a stall (no trades for a while).
//
// Guardrails are met by design: the stake is small (0.1 SOL) so the bot can
// spread across many coins, and a pacer opens tiny probe round trips on the
// most liquid curve passing a relaxed version of the same signal, only when
// the run's own fills or coins lag the pace the minimum bar (20 coins, 0.01
// SOL round trips) needs. Probes exit exactly like main positions.
//
// Pure function of the batches the harness sends: no clock, no randomness, no
// I/O, iteration only over insertion-ordered maps fed by the batch stream, so the
// two graded executions produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lookback (slots) for the trailing high the pullback is measured from. */
  highWindow: number;
  /** Enter only when price is at least this far below the trailing high (fraction). */
  pullbackMin: number;
  /** ...and not further than this (a collapse, not a pullback). */
  pullbackMax: number;
  /** Price must have bounced at least this far off the pullback low (fraction). */
  bounceMin: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Real SOL reserve window at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Recent-flow window (trades) the buy-back must show in. */
  flowTrades: number;
  /** Of those trades at least this share must be buys. */
  minBuyShare: number;
  /** Distinct buyers among those trades. */
  minBuyers: number;
  /** The most recent trade must be a buy (the turn is being bought). */
  lastMustBeBuy: boolean;
  /** No single sell of at least this many SOL in the last `bigSellWindow` slots. */
  bigSellSol: number;
  bigSellWindow: number;
  /** SOL per entry (one fixed buy, no adds). */
  stakeSol: number;
  /** Smallest buy worth sending (tx fees are ~105k lamports per order). */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit when the position's close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop when the close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: once the close value is up at least trailArm, exit on a fall
   *  of trail from its best close value. 0 = off. */
  trailArm: number;
  trail: number;
  /** Fade exit: exit an underwater position when net SOL over the last
   *  fadeWindow slots falls below -fadeNetSol. 0 = off. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  stallSlots: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most positions open at once. */
  maxOpen: number;
  /**
   * Guardrail pacing: the run must end with at least 20 coins on round trips of
   * 0.01 SOL or more. When the bot's own fills or coins lag targetFills /
   * targetCoins scaled by the share of paceSecs elapsed (block time since the
   * first batch), it opens tiny probe round trips on the most liquid curve
   * passing the relaxed probe signal, and exits each probe like a main
   * position (same take-profit, stop, fade and trail).
   */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** Relaxed entry thresholds for probes (same shape as the main signal). */
  probePullbackMin: number;
  probeBounceMin: number;
  probeBuyShare: number;
}

// Settings traded with. Chosen on the dev window with the local simulator,
// preferring flat regions of the grid over its single best cell.
export const DEFAULT_PARAMS: Params = {
  highWindow: 400,
  pullbackMin: 0.35,
  pullbackMax: 0.55,
  bounceMin: 0.04,
  minAge: 600,
  minRqSol: 3,
  maxRqSol: 80,
  flowTrades: 20,
  minBuyShare: 0.7,
  minBuyers: 5,
  lastMustBeBuy: true,
  bigSellSol: 2,
  bigSellWindow: 100,
  stakeSol: 0.15,
  minBuySol: 0.012,
  buySlipBps: 1500,
  takeProfit: 0.35,
  stopLoss: 0.15,
  trailArm: 0.1,
  trail: 0.05,
  fadeWindow: 30,
  fadeNetSol: 0.5,
  maxHold: 6000,
  stallSlots: 400,
  cooldown: 300,
  maxEntries: 2,
  maxOpen: 5,
  targetCoins: 22,
  targetFills: 100,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  probePullbackMin: 0.25,
  probeBounceMin: 0.03,
  probeBuyShare: 0.6,
};

const LAMPORTS = 1e9;
/** Protocol 95 bps + creator 30 bps of curve fees on every fill. */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** Best close value seen (SOL). */
  peakValue: number;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** Coins ever probed: a probe is one-shot per coin, so the pacer cannot
   *  re-trade the same coin round trip after round trip and bleed fees. */
  const probed = new Set<Pubkey>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.highWindow + 50;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, lastTradeSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Price of a trade from its post-trade virtual reserves. */
  const tradePrice = (vq: bigint, vt: bigint): number =>
    vt === 0n ? 0 : Number(vq) / Number(vt);

  /**
   * Entry signal on a curve's tape at slot `now`: a deep pullback from the
   * trailing high, already bouncing off its low, with buyers returning.
   * Thresholds are passed in so the pacer can reuse the same shape relaxed.
   */
  interface SignalThresholds {
    pullbackMin: number;
    bounceMin: number;
    minBuyShare: number;
    minBuyers: number;
    minAge: number;
    minRqSol: number;
    maxRqSol: number;
  }
  const entrySignal = (t: Tape, now: number, rqSol: number, th: SignalThresholds): boolean => {
    if (rqSol < th.minRqSol || rqSol > th.maxRqSol) return false;
    if (t.created === null || now - t.created < th.minAge) return false;
    const from = now - p.highWindow;
    let high = 0;
    let low = Infinity;
    let lowAfterHigh = Infinity;
    let highSlot = -1;
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.price > high) {
        high = tr.price;
        highSlot = tr.slot;
        lowAfterHigh = Infinity;
      }
      if (highSlot >= 0 && tr.slot > highSlot && tr.price < lowAfterHigh) lowAfterHigh = tr.price;
      if (tr.price < low) low = tr.price;
    }
    if (high <= 0 || lowAfterHigh === Infinity) return false;
    const pullback = 1 - lowAfterHigh / high;
    if (pullback < th.pullbackMin || pullback > p.pullbackMax) return false;
    const last = t.trades[t.trades.length - 1]!;
    const bounce = last.price / lowAfterHigh - 1;
    if (bounce < th.bounceMin) return false;
    // Recent flow: buyers stepping back in.
    const recent = t.trades.slice(-p.flowTrades);
    if (recent.length < p.flowTrades) return false;
    let buys = 0;
    let net = 0;
    const byUser = new Set<string>();
    for (const tr of recent) {
      if (tr.buy) {
        buys++;
        net += tr.sol;
        byUser.add(tr.user);
      } else {
        net -= tr.sol;
      }
    }
    if (buys / recent.length < th.minBuyShare) return false;
    if (byUser.size < th.minBuyers) return false;
    if (net <= 0) return false;
    if (p.lastMustBeBuy && !last.buy) return false;
    // No dump in progress: no big single sell recently.
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - p.bigSellWindow) break;
      if (!tr.buy && tr.sol >= p.bigSellSol) return false;
    }
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol: Number(e.sol_amount) / LAMPORTS,
            user: e.user,
            price: tradePrice(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          });
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of a position in SOL, curve and tx fees deducted. */
      const closeValue = (mint: Pubkey, pos: { token_amount: bigint }): number => {
        const curve = state.curves.get(mint);
        if (curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: take-profit, stop, hold limit, stall.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            probes.delete(mint);
            const t = tapeOf(mint);
            t.lastExit = now;
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint, pos);
        h.lastValue = value;
        if (value > h.peakValue) h.peakValue = value;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let exit = false;
        if (value >= cost * (1 + p.takeProfit)) exit = true;
        else if (value <= cost * (1 - p.stopLoss)) exit = true;
        else if (p.trailArm > 0 && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        else if (p.fadeNetSol > 0 && value < cost && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        else if (now - h.opened > p.maxHold) exit = true;
        else if (now - tapeOf(mint).lastTradeSlot > p.stallSlots) exit = true;
        if (!exit) continue;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries: one fixed buy per signal, no adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        if (slotsLeft <= 0) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || held.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const mainTh: SignalThresholds = {
          pullbackMin: p.pullbackMin, bounceMin: p.bounceMin, minBuyShare: p.minBuyShare,
          minBuyers: p.minBuyers, minAge: p.minAge, minRqSol: p.minRqSol, maxRqSol: p.maxRqSol,
        };
        if (!entrySignal(t, now, rqSol, mainTh)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        slotsLeft--;
        held.set(mint, { opened: now, invested: amount, lastValue: 0, peakValue: 0, probe: false });
        t.entries++;
      }

      // Guardrail pacing: tiny probe round trips when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          // Most liquid curve passing the relaxed probe signal, not already held.
          const probeTh: SignalThresholds = {
            pullbackMin: p.probePullbackMin, bounceMin: p.probeBounceMin, minBuyShare: p.probeBuyShare,
            minBuyers: 3, minAge: 400, minRqSol: 3, maxRqSol: 80,
          };
          let best: Pubkey | null = null;
          let bestRq = 0;
          for (const mint of traded) {
            if (held.has(mint) || probes.has(mint) || probed.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
            const t = tapes.get(mint)!;
            if (!entrySignal(t, now, rqSol, probeTh)) continue;
            if (rqSol > bestRq) {
              bestRq = rqSol;
              best = mint;
            }
          }
          if (best !== null && free >= p.probeSol + 2 * tx) {
            const capSol = Math.floor(Number(state.maxBuyLamports(best))) / LAMPORTS;
            const amount = Math.min(capSol, p.probeSol);
            if (amount >= p.minBuySol) {
              orders.push({ side: 'buy', mint: best, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
              probes.set(best, false);
              probed.add(best);
              held.set(best, { opened: now, invested: amount, lastValue: 0, peakValue: 0, probe: true });
              free -= amount + tx;
            }
          }
        }
      }
      return orders;
    },
  };
}

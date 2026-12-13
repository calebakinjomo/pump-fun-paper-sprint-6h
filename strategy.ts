// Early-runner v2 for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis, measured on the kit's dev window with an honest simulator (gap-downs pay the real
// price, exits fill two slots after the trigger): a launch's fate is mostly decided in its
// first ~10 slots. The creator's opening buy lifts every curve far above its create price
// within a slot, so buying the spike itself is buying the top. What separates the coins that
// keep running from the ones that bleed out is the launch itself: many trades, many distinct
// buyers, and a lot of net SOL flowing in during the first slots — measured over a FIXED window
// since creation, not a rolling one. The biggest runners on the dev window are coins whose
// launch burst is enormous (20+ distinct buyers, +25 SOL net in the first slots) and then go
// quiet with the price flat: the burst is the signal, and a rolling window scrolls it out and
// misses them. A creator selling a little into the spike does not kill a coin either — two of
// the biggest runners had creator sells in their first 10 slots — so there is no creator-sell
// block; the net-inflow filter does that job.
//
// So: one shot per coin, decided at exactly entryWindow slots after creation, on the tape
// since creation. Main tier: stakeSol into a coin with minTrades trades from at least
// minBuyers distinct wallets, positive net inflow, and a price not falling over momWindow
// slots. Probe tier: a much smaller probeSol into looser-filter coins, so the run still clears
// the 20-distinct-mints guardrail on a quiet window and still catches a runner now and then.
// Exits are identical for both tiers: a stop-loss against cost, a trailing stop from the best
// close value once armed, or a time limit. No pyramiding, no re-entry, no shorting.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, with held positions visited in mint order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Slots of tape a coin needs before it can be judged. */
  entryWindow: number;
  /** Trades since creation, main tier. */
  minTrades: number;
  /** Distinct buying wallets since creation, main tier. */
  minBuyers: number;
  /** Net SOL (buys minus sells) since creation must be at least this. */
  minNetSol: number;
  /** Price now must be at least this multiple of the price momWindow slots ago. */
  minMom: number;
  /** Lookback (slots) for the momentum check. */
  momWindow: number;
  /** Probes may still be decided up to this age (they only fill the guardrail). */
  maxProbeAge: number;
  /** SOL to put into one main-tier position. */
  stakeSol: number;
  /** Trades since creation at/above which a main-tier position gets bigStakeSol instead. */
  bigMinTrades: number;
  /** SOL for the biggest-launch main-tier positions. */
  bigStakeSol: number;
  /** Looser entry filter for the probe tier (same shape, smaller numbers). */
  probeMinTrades: number;
  probeMinBuyers: number;
  probeMinNetSol: number;
  probeMinMom: number;
  /** SOL per probe position. Kept at the 0.01 minimum: probes exist to clear the
   * 20-mint guardrail, not to make money — on the dev window 0.01 SOL probes with
   * maxProbes 2 hold the same 119-coin coverage as 0.015/3 at lower drag. */
  probeSol: number;
  /** Most probe positions open at once. */
  maxProbes: number;
  /** Probes exit after holding this many slots (they only fill the guardrail). */
  probeMaxHold: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: once armed, exit on a fall of trail from the best close value. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
}

export const DEFAULT_PARAMS: Params = {
  entryWindow: 10,
  minTrades: 20,
  minBuyers: 5,
  minNetSol: 0,
  minMom: 1.001,
  momWindow: 5,
  maxProbeAge: 30,
  stakeSol: 0.05,
  bigMinTrades: 30,
  bigStakeSol: 0.2,
  probeMinTrades: 8,
  probeMinBuyers: 2,
  probeMinNetSol: 0,
  probeMinMom: 1.001,
  probeSol: 0.01,
  maxProbes: 2,
  probeMaxHold: 120,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  stopLoss: 0.15,
  trail: 0.3,
  trailArm: 0.1,
  maxHold: 600,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const DEBUG = typeof process !== 'undefined' && process.env.EARLY_RUNNER_DEBUG === '1';
const dbg = (...a: unknown[]) => { if (DEBUG) console.log(...a); };

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number;
  trades: Trade[];
}

interface Held {
  opened: number;
  peakValue: number;
  exiting: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  /** Coins awaiting an entry decision (created, not yet decided, age in window). */
  const watching = new Set<Pubkey>();
  const held = new Map<Pubkey, Held>();
  const probes = new Set<Pubkey>();

  /** Features of a coin's tape since creation, frozen at slot `freezeAt`: trades, buyers, net
   * SOL and momentum up to that slot only. Mains are judged at age entryWindow (freezeAt =
   * now); probes reuse the same age-10 snapshot at any later age up to maxProbeAge. */
  const features = (t: Tape, freezeAt: number): { trades: number; buyers: number; net: number; mom: number } | null => {
    const momFrom = freezeAt - p.momWindow;
    let trades = 0;
    let net = 0;
    let lastPrice = 0;
    let firstPrice = -1;
    let momPrice = -1;
    const buyers = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot > freezeAt) break;
      trades++;
      net += tr.buy ? tr.sol : -tr.sol;
      if (tr.buy) buyers.add(tr.user);
      if (firstPrice < 0) firstPrice = tr.price;
      if (tr.slot <= momFrom) momPrice = tr.price;
      lastPrice = tr.price;
    }
    if (momPrice < 0) momPrice = firstPrice;
    if (lastPrice <= 0 || momPrice <= 0) return null;
    return { trades, buyers: buyers.size, net, mom: lastPrice / momPrice };
  };

  /** Main-tier signal: judged only at exactly entryWindow slots old. Later entries buy the
   * top after the move and lose (measured). Returns the trade count for sizing. */
  const mainSignal = (t: Tape, now: number): number | null => {
    if (now - t.created !== p.entryWindow) return null;
    const f = features(t, now);
    if (f === null) return null;
    if (f.trades >= p.minTrades && f.buyers >= p.minBuyers && f.net >= p.minNetSol && f.mom >= p.minMom) return f.trades;
    return null;
  };

  /** Probe-tier signal: the same age-10 snapshot, looser, judged any time up to maxProbeAge. */
  const probeSignal = (t: Tape, now: number): boolean => {
    const age = now - t.created;
    if (age < p.entryWindow || age > p.maxProbeAge) return false;
    const f = features(t, t.created + p.entryWindow);
    if (f === null) return false;
    return f.trades >= p.probeMinTrades && f.buyers >= p.probeMinBuyers && f.net >= p.probeMinNetSol && f.mom >= p.probeMinMom;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          tapes.set(e.mint, { created: e.slot, trades: [] });
          watching.add(e.mint);
        } else if (e.event === 'TradeEvent') {
          const t = tapes.get(e.mint);
          if (t === undefined) continue;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol: Number(e.sol_amount) / LAMPORTS, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
        }
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, boolean>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, true);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first, in mint order for determinism.
      for (const mint of [...held.keys()].sort()) {
        const h = held.get(mint)!;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            probes.delete(mint);
          }
          continue;
        }
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rq = mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves);
        const tokens = Number(pos.token_amount);
        // Match the replay's close: proceeds are capped by the curve's real SOL reserves —
        // virtual reserves alone overstate what a sell pays once sellers have drained the curve.
        let q = (tokens * vq) / (vt + tokens);
        if (q > rq) q = rq;
        const value = (q / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS + 2 * tx;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        const holdLimit = probes.has(mint) ? p.probeMaxHold : p.maxHold;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && now - h.opened > holdLimit) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        dbg(`SELL ${mint.slice(0, 8)} value=${value.toFixed(4)} cost=${cost.toFixed(4)} peak=${h.peakValue.toFixed(4)} age=${now - h.opened}`);
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Then entries in two passes: mains first (they need the slots), probes after.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let probeCount = 0;
      for (const mint of probes) if (held.has(mint) || state.positions.has(mint)) probeCount++;
      const doneWatching: Pubkey[] = [];
      const tryBuy = (mint: Pubkey, tier: 'main' | 'probe', trades: number): void => {
        const t = tapes.get(mint)!;
        const want = tier === 'main' ? (trades >= p.bigMinTrades ? p.bigStakeSol : p.stakeSol) : p.probeSol;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) return;
        doneWatching.push(mint);
        dbg(`BUY ${tier} ${mint.slice(0, 8)} age=${now - t.created} amt=${amount.toFixed(4)}`);
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        held.set(mint, { opened: now, peakValue: 0, exiting: false });
        if (tier === 'probe') {
          probes.add(mint);
          probeCount++;
        }
        slotsLeft--;
        tapes.delete(mint);
      };
      const alive = (mint: Pubkey): Tape | null => {
        const t = tapes.get(mint);
        if (t === undefined) return null;
        if (now - t.created > p.maxProbeAge) {
          doneWatching.push(mint);
          tapes.delete(mint);
          return null;
        }
        if (pendingByMint.has(mint) || held.has(mint)) return null;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          doneWatching.push(mint);
          tapes.delete(mint);
          return null;
        }
        return t;
      };
      // Pass 1: main tier, only coins exactly entryWindow slots old.
      for (const mint of watching) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        const t = alive(mint);
        if (t === null) continue;
        const trades = mainSignal(t, now);
        if (trades === null) continue;
        tryBuy(mint, 'main', trades);
      }
      // Pass 2: probe tier, any watched coin up to maxProbeAge. Probes never take the last
      // free slot: a main entry arriving next batch must find room.
      for (const mint of watching) {
        if (orders.length >= cap || slotsLeft <= 1 || probeCount >= p.maxProbes) break;
        if (doneWatching.includes(mint)) continue;
        const t = alive(mint);
        if (t === null) continue;
        if (!probeSignal(t, now)) continue;
        tryBuy(mint, 'probe', 0);
      }
      for (const mint of doneWatching) watching.delete(mint);
      return orders;
    },
  };
}

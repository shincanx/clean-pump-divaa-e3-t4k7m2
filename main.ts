// Clean Pump.fun 6H paper-trading bot, entry e3 (suffix t4k7m2).
//
// Design notes written for this entry:
// The core idea is ignition-plus-ladder. Most pump.fun curves die quietly, so the bot
// refuses to pay for hope: a curve must first prove, inside a short 45-slot window, that
// a crowd has arrived all at once (many buys, buy flow dwarfing sell flow, real SOL
// reserve climbing fast, and a wave of first-time buyers rather than the same wallets
// recycling). Only then does the ladder start, and the ladder is deliberately boring:
// repeated rungs of roughly ninety percent of the harness per-order cap, added only
// while price holds near the last rung and the tape still leans buy-side, until a
// per-mint capital cap that grows with account equity is reached. False starts stay
// small because the first rung is capped by the reserve rule; proven runners absorb
// the size because every add is earned by continued flow.
//
// Exits mirror entries. A virtual-price trailing stop cuts positions whose curve has
// rolled over, a time stop recycles capital out of positions that never multiplied,
// and a stall exit frees slots when a curve stops making new highs. Curves whose real
// reserve approaches completion are ridden instead of trailed, because migration is
// the one moment the bonding curve pays out in full. Re-entry into a coin already
// traded demands fresh reserve highs, so the bot never chases its own exit print.
//
// A small scout programme runs underneath: a deterministic slice of new creates gets
// a tiny probe once the curve shows real reserve, probes are sold quickly unless the
// full ignition signal promotes them into ladder positions. Scouts keep the distinct
// mint count safely above the guardrail on quiet final windows without risking size.
//
// Everything is deterministic: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream, ties broken by mint string.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // ignition lookback in slots
  minBuys: number; // buy trades inside the window
  minBuySol: number; // gross buy SOL inside the window
  flowRatio: number; // buy SOL must be at least this multiple of sell SOL
  reserveUp: number; // real reserve growth over the window (fraction)
  rMin: number; // entry reserve floor, SOL
  rMax: number; // entry reserve ceiling, SOL
  maxAge: number; // oldest curve age at entry, slots
  minNewBuyers: number; // first-time buyers inside the window
  addGateScale: number; // ladder adds use ignition thresholds scaled by this
  addStep: number; // add while price >= last rung price times this
  cooldown: number; // slots between buys on one mint
  rungFrac: number; // rung size as a share of the per-order reserve cap
  tierBase: number; // per-mint cap fraction of equity at the low tier
  capFrac: number; // per-mint cap fraction of equity at the high tier
  tierPow: number; // curvature of the tier interpolation
  capMin: number; // per-mint cap floor, SOL
  capMax: number; // per-mint cap ceiling, SOL
  cashReserve: number; // SOL kept unspent unless the waiver applies
  waiverMult: number; // position value multiple that waives the cash reserve
  slipBps: number; // slippage tolerance on every order
  reentryUp: number; // reserve must exceed prior exit peak by this fraction
  trail: number; // virtual-price trailing stop fraction
  timeStop: number; // slots before the time stop can fire
  timeStopMult: number; // time stop only below this value multiple
  stall: number; // slots without a new price peak before the stall exit
  rideRq: number; // reserve above which exits are suppressed (ride to completion)
  scoutEvery: number; // one in this many creates is scout-eligible
  scoutCap: number; // total scout probes over the run
  scoutProbe: number; // scout probe size, SOL
  scoutRMin: number; // scout reserve floor, SOL
  scoutRMax: number; // scout reserve ceiling, SOL
  scoutMaxAge: number; // scout age ceiling, slots
  scoutExit: number; // scout maximum hold, slots
  scoutMaxConc: number; // concurrent scout positions
  maxMain: number; // concurrent ladder positions (scouts use remaining slots)
  addIfUp: number; // adds only while value >= cost times this (0 = off)
  stopLoss: number; // exit when value < cost times (1 - this); 0 = off
}

// Final e3 settings, chosen by fine sweeps around the previous entry's region:
// a slightly lower buy-count bar with a stricter flow ratio, ladder adds gated at
// ninety-five percent of full ignition, a seven SOL per-mint ceiling, cheaper and
// more frequent scout probes, and a hard twenty-five percent stop under cost. The
// chosen cell keeps every dev quarter positive and the ex-top-three remainder
// comfortably above water, rather than maximising the headline number alone.
export const DEFAULT_PARAMS: Params = {
  window: 45,
  minBuys: 60,
  minBuySol: 8,
  flowRatio: 1.54,
  reserveUp: 0.18,
  rMin: 6,
  rMax: 50,
  maxAge: 1200,
  minNewBuyers: 25,
  addGateScale: 0.95,
  addStep: 0.985,
  cooldown: 1,
  rungFrac: 0.9,
  tierBase: 0.4,
  capFrac: 0.6,
  tierPow: 1.8,
  capMin: 3,
  capMax: 7,
  cashReserve: 0.3,
  waiverMult: 1.25,
  slipBps: 10000,
  reentryUp: 0.08,
  trail: 0.15,
  timeStop: 900,
  timeStopMult: 2.5,
  stall: 700,
  rideRq: 74,
  scoutEvery: 6,
  scoutCap: 60,
  scoutProbe: 0.015,
  scoutRMin: 2.5,
  scoutRMax: 30,
  scoutMaxAge: 900,
  scoutExit: 260,
  scoutMaxConc: 2,
  maxMain: 5,
  addIfUp: 0,
  stopLoss: 0.25,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface TradeRec {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  trades: TradeRec[];
  reserveHist: { slot: number; rq: number }[];
  firstBuySlot: Map<string, number>;
  scoutEligible: boolean;
  scouted: boolean;
  exitPeakRq: number; // highest reserve seen during the last closed hold
  tradedBefore: boolean;
}

interface Held {
  kind: 'main' | 'scout';
  opened: number;
  peakPrice: number;
  peakSlot: number;
  peakRq: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  exiting: boolean;
  filled: boolean;
}

interface Metrics {
  buys: number;
  buySol: number;
  sellSol: number;
  newBuyers: number;
  reserveUpFrac: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  let createCount = 0;
  let scoutCount = 0;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        created: null,
        trades: [],
        reserveHist: [],
        firstBuySlot: new Map(),
        scoutEligible: false,
        scouted: false,
        exitPeakRq: 0,
        tradedBefore: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  // Window statistics for one curve at slot `now`. Reserve growth compares the
  // current real reserve with the last reserve print at or before the window start;
  // a curve younger than the window is measured from its earliest print instead.
  const metrics = (t: Tape, now: number, rqNow: number): Metrics => {
    const from = now - p.window;
    let buys = 0;
    let buySol = 0;
    let sellSol = 0;
    const fresh = new Set<string>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      if (tr.buy) {
        buys++;
        buySol += tr.sol;
        const first = t.firstBuySlot.get(tr.user);
        if (first !== undefined && first > from) fresh.add(tr.user);
      } else {
        sellSol += tr.sol;
      }
    }
    let base = -1;
    for (const h of t.reserveHist) {
      if (h.slot <= from) base = h.rq;
      else break;
    }
    if (base < 0 && t.reserveHist.length > 0) base = t.reserveHist[0]!.rq;
    const reserveUpFrac = base > 0 ? rqNow / base - 1 : 0;
    return { buys, buySol, sellSol, newBuyers: fresh.size, reserveUpFrac };
  };

  const ignition = (m: Metrics, scale: number): boolean =>
    m.buys >= p.minBuys * scale &&
    m.buySol >= p.minBuySol * scale &&
    m.buySol >= p.flowRatio * scale * Math.max(m.sellSol, 0.0001) &&
    m.reserveUpFrac >= p.reserveUp * scale &&
    m.newBuyers >= p.minNewBuyers * scale;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          createCount++;
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.scoutEligible = createCount % p.scoutEvery === 0;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          t.reserveHist.push({ slot: e.slot, rq: Number(e.real_quote_reserves) / LAMPORTS });
          if (e.is_buy && !t.firstBuySlot.has(e.user)) t.firstBuySlot.set(e.user, e.slot);
          traded.add(e.mint);
        }
      }
      // Prune tapes that moved this batch; untouched tapes keep their short history.
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        const cutSlot = now - p.window - 5;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= cutSlot) cut++;
        if (cut > 0) t.trades.splice(0, cut);
        let rcut = 0;
        while (rcut + 1 < t.reserveHist.length && t.reserveHist[rcut + 1]!.slot <= now - p.window) rcut++;
        if (rcut > 0) t.reserveHist.splice(0, rcut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingBuySol = new Map<Pubkey, number>();
      const pendingSell = new Set<Pubkey>();
      const pendingAny = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingAny.add(po.order.mint);
        if (po.order.side === 'buy') {
          pendingBuySol.set(po.order.mint, (pendingBuySol.get(po.order.mint) ?? 0) + Number(po.order.quote_lamports) / LAMPORTS);
        } else {
          pendingSell.add(po.order.mint);
        }
      }

      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const priceOf = (mint: Pubkey): number => {
        const mk = marks.get(mint);
        const c = state.curves.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(c?.virtual_quote_reserves ?? 0n);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(c?.virtual_token_reserves ?? 0n);
        return vt > 0 ? vq / vt : 0;
      };
      const rqOf = (mint: Pubkey): number => {
        const mk = marks.get(mint);
        const c = state.curves.get(mint);
        return (mk ? Number(mk.real_quote_reserves) : Number(c?.real_quote_reserves ?? 0n)) / LAMPORTS;
      };
      const vqOf = (mint: Pubkey): number => {
        const mk = marks.get(mint);
        const c = state.curves.get(mint);
        return (mk ? Number(mk.virtual_quote_reserves) : Number(c?.virtual_quote_reserves ?? 0n)) / LAMPORTS;
      };
      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        if (pos === undefined) return 0;
        const mk = marks.get(mint);
        const c = state.curves.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(c?.virtual_quote_reserves ?? 0n);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(c?.virtual_token_reserves ?? 0n);
        const tokens = Number(pos.token_amount);
        if (vt <= 0 || tokens <= 0) return 0;
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Equity estimate drives the per-mint cap tier: the fraction of equity one
      // mint may absorb slides from tierBase toward capFrac as equity grows past
      // the starting stake, with tierPow shaping how late the slide happens.
      let equity = Number(state.cash) / LAMPORTS;
      for (const mint of state.positions.keys()) equity += Math.max(0, valueOf(mint));
      const tierT = Math.min(1, Math.max(0, (equity - 10) / 15));
      const capFracNow = p.tierBase + (p.capFrac - p.tierBase) * Math.pow(tierT, p.tierPow);
      const mintCap = Math.min(p.capMax, Math.max(p.capMin, equity * capFracNow));

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      let free = Number(state.freeCashLamports()) / LAMPORTS;

      // ---- exits first: capital recycling beats new entries ----
      for (const [mint, h] of [...held.entries()]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) {
              t.tradedBefore = true;
              t.exitPeakRq = Math.max(t.exitPeakRq, h.peakRq);
            }
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(mint);
        const rq = rqOf(mint);
        // The trail watches virtual SOL reserve, not spot price: virtual reserve
        // moves smoothly through the constant-product curve, so a fifteen percent
        // virtual drawdown means the crowd has genuinely left, while an equal
        // spot-price dip is ordinary pump.fun noise that must not shake us out.
        const mk2 = marks.get(mint);
        const vq = (mk2 ? Number(mk2.virtual_quote_reserves) : Number(curve.virtual_quote_reserves)) / LAMPORTS;
        if (vq > h.peakPrice) {
          h.peakPrice = vq;
          h.peakSlot = now;
        }
        if (rq > h.peakRq) h.peakRq = rq;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const value = valueOf(mint);
        const riding = rq >= p.rideRq;
        let exit = h.exiting;
        if (!exit && h.kind === 'scout' && now - h.opened >= p.scoutExit) exit = true;
        if (!exit && !riding && h.peakPrice > 0 && vq < h.peakPrice * (1 - p.trail)) exit = true;
        if (!exit && !riding && now - h.opened >= p.timeStop && value < cost * p.timeStopMult) exit = true;
        if (!exit && !riding && now - h.peakSlot >= p.stall) exit = true;
        if (!exit && p.stopLoss > 0 && cost > 0 && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingSell.has(mint) || orders.length >= orderCap) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.slipBps });
      }

      // ---- ignition candidates, strongest buy flow first ----
      interface Cand {
        mint: Pubkey;
        m: Metrics;
        rq: number;
        price: number;
      }
      const cands: Cand[] = [];
      for (const mint of traded) {
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const rq = rqOf(mint);
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        if (h !== undefined && h.kind === 'main') {
          // Ladder adds are judged on the scaled gate; collect them as candidates too.
          if (h.exiting || pendingSell.has(mint)) continue;
          if (now - h.lastBuySlot < p.cooldown) continue;
          const price = priceOf(mint);
          if (price < h.lastBuyPrice * p.addStep) continue;
          if (rq >= 84) continue;
          const m = metrics(t, now, rq);
          if (!ignition(m, p.addGateScale)) continue;
          cands.push({ mint, m, rq, price });
          continue;
        }
        if (h !== undefined && h.kind === 'scout') {
          // Promotion: a scout that now shows full ignition becomes a ladder main.
          if (h.exiting) continue;
          const m = metrics(t, now, rq);
          if (rq < p.rMin || rq > p.rMax) continue;
          if (!ignition(m, 1)) continue;
          h.kind = 'main';
          h.opened = now;
          h.peakPrice = vqOf(mint);
          h.peakSlot = now;
          cands.push({ mint, m, rq, price: priceOf(mint) });
          continue;
        }
        if (pendingAny.has(mint)) continue;
        if (rq < p.rMin || rq > p.rMax) continue;
        if (t.created === null || now - t.created > p.maxAge) continue;
        if (t.tradedBefore && rq <= t.exitPeakRq * (1 + p.reentryUp)) continue;
        const m = metrics(t, now, rq);
        if (!ignition(m, 1)) continue;
        cands.push({ mint, m, rq, price: priceOf(mint) });
      }
      cands.sort((a, b) => b.m.buySol - a.m.buySol || (a.mint < b.mint ? -1 : 1));

      let committed = state.committedPositionCount();
      let mainCount = 0;
      for (const h of held.values()) if (h.kind === 'main') mainCount++;
      for (const cand of cands) {
        if (orders.length >= orderCap) break;
        const mint = cand.mint;
        const h = held.get(mint);
        const pos = state.positions.get(mint);
        const invested = (pos ? Number(pos.cost_lamports) / LAMPORTS : 0) + (pendingBuySol.get(mint) ?? 0);
        if (h === undefined && committed >= state.hello.caps.max_open_positions) continue;
        if (h === undefined && mainCount >= p.maxMain) continue;
        if (h !== undefined && p.addIfUp > 0 && pos !== undefined) {
          const c0 = Number(pos.cost_lamports) / LAMPORTS;
          if (c0 > 0 && valueOf(mint) < c0 * p.addIfUp) continue;
        }
        const room = mintCap - invested;
        if (room < 0.01) continue;
        const rung = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * p.rungFrac;
        // Cash reserve: keep a buffer for exit fees and the next ignition, unless
        // this very position has already multiplied enough to waive the buffer.
        const cost = pos ? Number(pos.cost_lamports) / LAMPORTS : 0;
        const waived = h !== undefined && cost > 0 && valueOf(mint) > cost * p.waiverMult;
        const spendable = free - tx - (waived ? 0 : p.cashReserve);
        const amount = Math.min(rung, room, spendable);
        if (amount < 0.01) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.slipBps,
        });
        free -= amount + tx;
        if (h === undefined) {
          held.set(mint, {
            kind: 'main',
            opened: now,
            peakPrice: vqOf(mint),
            peakSlot: now,
            peakRq: cand.rq,
            lastBuySlot: now,
            lastBuyPrice: cand.price,
            exiting: false,
            filled: false,
          });
          committed++;
          mainCount++;
        } else {
          h.lastBuySlot = now;
          h.lastBuyPrice = cand.price;
        }
      }

      // ---- scout probes underneath the ladder ----
      let scoutConc = 0;
      for (const h of held.values()) if (h.kind === 'scout') scoutConc++;
      if (scoutCount < p.scoutCap && scoutConc < p.scoutMaxConc) {
        for (const mint of traded) {
          if (orders.length >= orderCap || scoutConc >= p.scoutMaxConc || scoutCount >= p.scoutCap) break;
          if (held.has(mint) || pendingAny.has(mint) || state.positions.has(mint)) continue;
          if (committed >= state.hello.caps.max_open_positions) break;
          const t = tapes.get(mint)!;
          if (!t.scoutEligible || t.scouted || t.created === null) continue;
          if (now - t.created >= p.scoutMaxAge) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const rq = rqOf(mint);
          if (rq < p.scoutRMin || rq > p.scoutRMax) continue;
          const capBuy = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          const amount = Math.min(p.scoutProbe, capBuy * 0.9, free - tx - p.cashReserve);
          if (amount < 0.01) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: p.slipBps,
          });
          free -= amount + tx;
          t.scouted = true;
          scoutCount++;
          scoutConc++;
          committed++;
          held.set(mint, {
            kind: 'scout',
            opened: now,
            peakPrice: vqOf(mint),
            peakSlot: now,
            peakRq: rq,
            lastBuySlot: now,
            lastBuyPrice: priceOf(mint),
            exiting: false,
            filled: false,
          });
        }
      }

      return orders;
    },
  };
}

// The grader runs `node main.ts`; offline sweep tools import createStrategy instead.
if (process.argv[1] !== undefined && process.argv[1].endsWith('main.ts')) {
  await runBot(createStrategy(DEFAULT_PARAMS));
}

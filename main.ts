// cbbtc-core-filler-governor: a cbBTC/USDC 1-minute scalp bot for make.fun's
// btc-race-4h-20261129-1500 ("BTC scalp race on 1-minute bars", 4-hour race,
// $100 pot, top 50 paid). Long only, $1,000 paper, agent-fun/bars-replay/v1.
//
// Why this shape, from the dev window's own numbers (1,440 bars, 28-29 Nov):
// one-minute BTC noise is ~5.7 bps (stdev) while a full-size round trip costs
// ~26 bps in fee (4) + slippage (2) + price impact (~7 per side). Only 0.7%
// of bars move more than a round trip costs, so per-bar scalping and every
// fast-signal baseline in the kit (EMA-cross, RSI-Bollinger, ADX) lose
// -$41 to -$91 on the dev window. The only thing that made money was
// holding through the one big rally (+222 bps in the last 4 hours). So the
// bot splits the job in two:
//
//   * CORE (the PnL layer): one big position, 80% of cash, entered only on
//     a strong confirmed breakout -- 45-bar return above +60 bps AND the
//     close above the 30-bar high -- and held with a wide 120 bps trailing
//     stop plus a -80 bps 45-bar momentum exit, so normal 1-minute pullbacks
//     (up to ~90 bps inside the rally) cannot shake it out. After an exit
//     it never chases: a re-entry needs the close BELOW the previous exit
//     fill price (buy the pullback, never the top). In the dev window this
//     fires once and catches the rally; on an older, choppier window the
//     same rule blocks three top-chasing re-entries that each lost $8-11.
//   * FILLER (the guardrail layer): the race requires >= 20 filled trades
//     in 240 bars, so while flat -- and also while a core position is held,
//     in the weight room the core leaves -- the bot buys $100 dips (close
//     8 bps under the 15-bar high, only on an uptick off the dip) and exits
//     at +12 / -8 bps or after 10 bars. A filler round trip costs ~$0.26,
//     so it is a cheap way to buy trade count, not a profit engine.
//   * GOVERNOR: the bot counts its own filled trades against the bars
//     elapsed and escalates when behind pace (1 trade per 7 bars, target
//     22): the dip threshold loosens 8 -> 5 -> 3 -> 2 bps, the lookback
//     window shortens 15 -> 10 -> 5 bars, the uptick filter drops, and
//     past bar 180 with fewer than 18 trades it enters emergency mode.
//     Once 22 trades are banked the filler stops entirely, so the dev
//     window is not bled dry by guardrail trades.
//
// Everything is a pure function of the bars seen so far: no clock, no
// environment, no randomness, no network, no files outside the repo. Two
// runs on the same data produce identical orders. All money is bigint
// quote units (micro-USDC); all prices are bigint at the symbol's scale.
// At most one order per batch is ever sent.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10000n;
const MAX_SLIPPAGE_BPS = 300; // 3%: far above any observed 1-minute move (max 102 bps)

// --- core (PnL layer) ---
const CORE_LOOKBACK = 45; // bars of closes for the breakout return
const CORE_RET_BPS = 60n; // 45-bar return must beat +60 bps
const CORE_HIGH_BARS = 30; // close must beat the high of the last 30 bars
const CORE_TRAIL_BPS = 120n; // trailing stop from the peak close since entry
const CORE_EXIT_RET_BPS = -80n; // exit when the 45-bar return falls below this
const CORE_COOLDOWN_BARS = 60; // bars to wait after a core exit before re-entry
const CORE_PCT_BPS = 8000n; // core buy spends 80% of cash (room left for filler)

// --- filler (guardrail layer) ---
const FILLER_SIZE = 102_000_000n; // $102 per filler buy (min notional $100; +2% headroom so an 8 bps SL dip stays >= $100)
const FILLER_MAX_OPEN = 300_000_000n; // cap on filler notional held at once ($300)
const FILLER_TP_BPS = 12n; // take profit, bps above the filler average entry
const FILLER_SL_BPS = 8n; // stop loss, bps below the filler average entry
const FILLER_MAX_HOLD = 10; // bars, then exit at the market whatever the price
const FILLER_Z_BPS = [8n, 5n, 3n, 2n]; // dip below the window high, per governor level
const FILLER_WIN_BARS = [15, 15, 10, 5]; // window high lookback, per governor level
const FILLER_EMERG_TP_BPS = 8n; // emergency exits are tighter (faster turnover)
const FILLER_EMERG_SL_BPS = 8n;

// --- governor (trade-count pacing) ---
const GOV_TARGET_TRADES = 22; // stop filling once this many trades are banked
const GOV_PACE_BARS = 7; // target pace: 1 trade per 7 bars until the target
const GOV_BEHIND = [3, 6, 9]; // behind-pace counts that raise the governor level
const EMERGENCY_BAR = 180; // past this bar, with few trades, escalate hardest
const EMERGENCY_TRADES = 18;

/** Floored (a - b) / b in bps, as a bigint. Matches Python-style floor division. */
function retBps(a: bigint, b: bigint): bigint {
  const d = (a - b) * BPS;
  const q = d / b; // BigInt division truncates toward zero
  if (d < 0n && d % b !== 0n) return q - 1n;
  return q;
}

function maxOf(values: bigint[]): bigint {
  let m = values[0]!;
  for (const v of values) if (v > m) m = v;
  return m;
}

type Kind = 'core' | 'filler';

interface PendingOrder {
  kind: Kind;
  notional: bigint; // buy notional; 0n for sells
  tpBps: bigint; // filler exit targets carried with a filler buy
  slBps: bigint;
}

class Bot {
  // price history (closes and highs, oldest first, warm-up bars included)
  private closes: bigint[] = [];
  private highs: bigint[] = [];

  // trade-count governor
  private trades = 0;

  // core sub-position (one open position, split into core + filler lots)
  private coreQty = 0n;
  private corePeakClose = 0n;
  private coreEntryBar = -1;
  private coreCooldownUntil = -1;
  private lastCoreExitPrice = 0n;
  private retWasLow = true;

  // filler sub-position
  private filQty = 0n;
  private filAvgPrice = 0n;
  private filEntryBar = -1;
  private filTpBps = FILLER_TP_BPS;
  private filSlBps = FILLER_SL_BPS;
  private filNotionalOpen = 0n;

  // orders sent on the previous batch, awaiting their fill report
  private pending = new Map<string, PendingOrder>();
  private nextCoreId = 1;
  private nextFilId = 1;

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1) Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      const sent = this.pending.get(fill.client_id);
      if (sent === undefined) continue; // the harness's own flatten, or unknown
      this.pending.delete(fill.client_id);
      if (fill.status !== 'filled') continue; // rejected: no position change
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        this.trades += 1;
        if (sent.kind === 'core') {
          this.coreQty += qty;
          this.corePeakClose = 0n;
          this.coreEntryBar = this.barIdx(state);
        } else {
          if (this.filQty === 0n) {
            this.filAvgPrice = BigInt(fill.price);
            this.filEntryBar = this.barIdx(state);
            this.filTpBps = sent.tpBps;
            this.filSlBps = sent.slBps;
          } else {
            this.filAvgPrice =
              (this.filAvgPrice * this.filQty + BigInt(fill.price) * qty) /
              (this.filQty + qty);
          }
          this.filQty += qty;
          this.filNotionalOpen += sent.notional;
        }
      } else {
        this.trades += 1;
        if (sent.kind === 'core') {
          // a core exit sells the whole position (core + any filler lots)
          this.coreQty = 0n;
          this.filQty = 0n;
          this.filNotionalOpen = 0n;
          this.coreCooldownUntil = this.barIdx(state) + CORE_COOLDOWN_BARS;
          this.lastCoreExitPrice = BigInt(fill.price);
          this.retWasLow = false;
        } else {
          this.filQty -= qty;
          if (this.filQty <= 0n) {
            this.filQty = 0n;
            this.filNotionalOpen = 0n;
          }
        }
      }
    }

    // 2) Observe this batch's bar.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const high = BigInt(bar.h);
    this.closes.push(close);
    this.highs.push(high);
    if (this.coreQty > 0n && close > this.corePeakClose) this.corePeakClose = close;

    // No trading on warm-up batches (orders there are rejected anyway).
    if (state.warmingUp) return [];

    const barIdx = this.barIdx(state);
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const totalQty = this.coreQty + this.filQty;

    // 45-bar return of the latest close, when enough history exists.
    const rlb =
      this.closes.length >= CORE_LOOKBACK + 1
        ? retBps(close, this.closes[this.closes.length - CORE_LOOKBACK - 1]!)
        : null;

    // 3) Core exit: trailing stop from the peak close, or momentum collapse.
    if (this.coreQty > 0n) {
      const trailHit =
        this.corePeakClose > 0n &&
        close * BPS < this.corePeakClose * (BPS - CORE_TRAIL_BPS);
      const momExit = rlb !== null && rlb < CORE_EXIT_RET_BPS;
      if (trailHit || momExit) {
        return [this.sellAll(state, 'core')];
      }
    }

    // 4) Core entry (takes precedence over a filler exit: its signal is
    // fleeting -- a 45-bar breakout that is gone one bar later).
    if (rlb !== null && rlb < 0n) this.retWasLow = true;
    if (this.coreQty === 0n && rlb !== null && barIdx >= this.coreCooldownUntil) {
      const hi30 = maxOf(this.highs.slice(-(CORE_HIGH_BARS + 1), -1));
      const belowExitOk =
        this.lastCoreExitPrice === 0n || close < this.lastCoreExitPrice;
      if (rlb > CORE_RET_BPS && close > hi30 && this.retWasLow && belowExitOk) {
        const notional = (state.cash * CORE_PCT_BPS) / BPS;
        if (notional >= minNotional) {
          return [this.buy(state, notional, 'core', FILLER_TP_BPS, FILLER_SL_BPS)];
        }
      }
    }

    // 5) Filler exit: take profit, stop loss, or max hold. A partial sell
    // must be worth the minimum notional at the latest close unless it
    // empties the position; otherwise hold the lot (it rides with the core
    // exit or the end-of-window flatten).
    if (this.filQty > 0n) {
      const tpHit = close * BPS >= this.filAvgPrice * (BPS + this.filTpBps);
      const slHit = close * BPS <= this.filAvgPrice * (BPS - this.filSlBps);
      const aged = barIdx - this.filEntryBar >= FILLER_MAX_HOLD;
      if (tpHit || slHit || aged) {
        const empties = this.filQty === totalQty;
        if (empties || state.value(SYMBOL, this.filQty) >= minNotional) {
          return [this.sell(state, this.filQty, 'filler')];
        }
      }
    }

    // 6) Filler entry, paced by the governor.
    if (this.trades < GOV_TARGET_TRADES) {
      const target = Math.min(GOV_TARGET_TRADES, Math.floor((barIdx + 1) / GOV_PACE_BARS));
      const behind = target - this.trades;
      let level = 0;
      if (behind >= GOV_BEHIND[2]!) level = 3;
      else if (behind >= GOV_BEHIND[1]!) level = 2;
      else if (behind >= GOV_BEHIND[0]!) level = 1;
      let tp = FILLER_TP_BPS;
      let sl = FILLER_SL_BPS;
      let needUptick = true;
      if (barIdx >= EMERGENCY_BAR && this.trades < EMERGENCY_TRADES) {
        level = 3;
        tp = FILLER_EMERG_TP_BPS;
        sl = FILLER_EMERG_SL_BPS;
        needUptick = false;
      } else if (level === 3) {
        needUptick = false;
      }
      const win = FILLER_WIN_BARS[level]!;
      const z = FILLER_Z_BPS[level]!;
      if (this.highs.length >= win + 1) {
        const hi = maxOf(this.highs.slice(-(win + 1), -1));
        const thresh = (hi * (BPS - z)) / BPS;
        const uptickOk =
          !needUptick ||
          (this.closes.length >= 2 && close > this.closes[this.closes.length - 2]!);
        if (
          uptickOk &&
          close <= thresh &&
          state.cash >= FILLER_SIZE &&
          this.filNotionalOpen + FILLER_SIZE <= FILLER_MAX_OPEN &&
          state.weightRoom(SYMBOL) >= FILLER_SIZE
        ) {
          return [this.buy(state, FILLER_SIZE, 'filler', tp, sl)];
        }
      }
    }

    return [];
  }

  /** Scored-bar index: batches after the warm-up count from zero. */
  private barIdx(state: BarsState): number {
    return state.seq - state.warmupBars;
  }

  private buy(
    _state: BarsState,
    notional: bigint,
    kind: Kind,
    tpBps: bigint,
    slBps: bigint,
  ): OrderInput {
    const id =
      kind === 'core' ? `c${this.nextCoreId++}` : `f${this.nextFilId++}`;
    this.pending.set(id, { kind, notional, tpBps, slBps });
    return {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: id,
    };
  }

  private sell(_state: BarsState, qty: bigint, kind: Kind): OrderInput {
    const id =
      kind === 'core' ? `c${this.nextCoreId++}` : `f${this.nextFilId++}`;
    this.pending.set(id, { kind, notional: 0n, tpBps: 0n, slBps: 0n });
    return {
      side: 'sell',
      symbol: SYMBOL,
      qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
      client_id: id,
    };
  }

  private sellAll(state: BarsState, kind: Kind): OrderInput {
    const qty = state.positions.get(SYMBOL)?.qty ?? this.coreQty + this.filQty;
    return this.sell(state, BigInt(qty), kind);
  }
}

const bot = new Bot();
await runBars({ onBatch: (state, batch) => bot.onBatch(state, batch) });

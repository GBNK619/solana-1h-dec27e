// Validated locally (grade-local dev) before submission.
// Regime-Adaptive Rotation + Dip Harvest — deterministic paper bot for
// make.fun solana-bars-1h (bars-forward-72h, ranked by net_pnl).
// Paper only: no keys, no network, no randomness, no clock reads.
//
// Idea, in one paragraph: hourly Solana alts trend in bursts and mean-revert
// violently in between, and a 72-bar window is too short to wait for slow
// signals. So the bot (1) reads market regime from breadth across the whole
// universe and scales total exposure (risk-on ~92%, neutral ~55%, risk-off
// ~20% dip-only), keeping the rest as a cash reserve; (2) ranks symbols by a
// volatility-normalised blend of trend, 12h momentum and an oversold
// mean-reversion bonus, and holds only the top few positive scorers, sized
// inversely to their volatility and capped under the 25% weight limit;
// (3) refuses to chase (volatility and 1-bar spike gates, pool-impact check);
// and (4) exits on ATR-aware stops, trailing stops and trend breaks, with a
// portfolio drawdown brake far inside the 25% guardrail. Hysteresis and a
// per-symbol cooldown keep turnover — and the 10bps fee + impact — down,
// while rotation still clears the 8-trade minimum.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables (round numbers on purpose: nothing fitted to the dev window)
const MAX_HOLDINGS = 5;
const WEIGHT_CAP = 0.24; // under caps.max_weight_bps (2500)
const EXPOSURE = { on: 0.92, neutral: 0.55, off: 0.2 };
const REBALANCE_BAND = 0.05; // of equity; smaller drift is left alone
const MIN_TRADE_FRAC = 0.0075; // of equity (~$75 on $10k): fees stay trivial
const COOLDOWN_BARS = 6;
const ATR_GATE = 0.045; // no new buys above 4.5% hourly ATR
const SPIKE_GATE = 0.06; // no chasing a >6% single bar
const IMPACT_GATE_BPS = 120n; // skip buys whose pool impact alone exceeds this
const DD_BRAKE = 0.1; // halve exposure beyond 10% portfolio drawdown
const DD_HALT = 0.16; // flatten + pause beyond 16% (guardrail is 25%)
const HALT_BARS = 12;

interface Series {
  closes: number[];
  highs: number[];
  lows: number[];
  peakSinceEntry: number;
  lastTradeSeq: number;
}

const series = new Map<string, Series>();
const pending = new Set<string>();
let peakEquity = 0;
let haltUntilSeq = -1;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], highs: [], lows: [], peakSinceEntry: 0, lastTradeSeq: -99 };
    series.set(symbol, s);
  }
  return s;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

function ema(xs: number[], period: number): number {
  const k = 2 / (period + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = xs[i]! * k + e * (1 - k);
  return e;
}

function rsi(closes: number[], period = 14): number {
  if (closes.length < 3) return 50;
  const n = Math.min(period, closes.length - 1);
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i]! - closes[i - 1]!;
    if (d > 0) gain += d;
    else loss -= d;
  }
  if (loss === 0) return gain === 0 ? 50 : 100;
  return 100 - 100 / (1 + gain / loss);
}

/** ATR as a fraction of price, over up to `period` bars. */
function atrPct(s: Series, period = 14): number {
  const n = Math.min(period, s.closes.length - 1);
  if (n < 1) return 0.01;
  let sum = 0;
  for (let i = s.closes.length - n; i < s.closes.length; i++) {
    const pc = s.closes[i - 1]!;
    sum += Math.max(s.highs[i]! - s.lows[i]!, Math.abs(s.highs[i]! - pc), Math.abs(s.lows[i]! - pc));
  }
  return sum / n / s.closes[s.closes.length - 1]!;
}

function ret(closes: number[], bars: number): number {
  if (closes.length <= bars) return 0;
  return closes[closes.length - 1]! / closes[closes.length - 1 - bars]! - 1;
}

function volPct(closes: number[], bars = 12): number {
  const n = Math.min(bars, closes.length - 1);
  if (n < 2) return 0.01;
  const rs: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) rs.push(Math.log(closes[i]! / closes[i - 1]!));
  const m = mean(rs);
  return Math.max(0.002, Math.sqrt(mean(rs.map((r) => (r - m) ** 2))));
}

interface Signal {
  symbol: string;
  score: number;
  atr: number;
  price: number;
  dip: boolean;
  chaseBlocked: boolean;
}

function signal(symbol: string, s: Series): Signal | null {
  const c = s.closes;
  if (c.length < 4) return null;
  const price = c[c.length - 1]!;
  const atr = atrPct(s);
  const vol = volPct(c);
  const fast = ema(c.slice(-36), 6);
  const slow = ema(c.slice(-48), 18);
  const trend = (fast / slow - 1) / Math.max(vol, 0.004); // vol-normalised
  const mom = ret(c, Math.min(12, c.length - 1)) / (vol * Math.sqrt(12));
  const r = rsi(c);
  const sma = mean(c.slice(-24));
  const z = (price - sma) / Math.max(sma * vol * Math.sqrt(Math.min(24, c.length)), 1e-12);
  const lastBar = ret(c, 1);
  // Mean-reversion bonus only for a genuine oversold dip that has stopped
  // free-falling (last bar not another leg down).
  const dip = r < 32 && z < -0.9 && lastBar > -2.5 * vol;
  let score = 0.55 * trend + 0.45 * mom;
  if (dip) score += 0.6 + Math.min(0.4, -z * 0.2);
  if (r > 78) score -= 0.8; // overbought: let others carry it
  if (price < slow && !dip) score -= 0.5; // below slow trend needs a dip excuse
  return { symbol, score, atr, price, dip, chaseBlocked: atr > ATR_GATE || lastBar > SPIKE_GATE };
}

await runBars({
  onBatch(state, batch) {
    // Record history first (warm-up bars included: they are free signal).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const scale = 10 ** meta.price_scale;
      const s = getSeries(bar.symbol);
      s.closes.push(Number(bar.c) / scale);
      s.highs.push(Number(bar.h) / scale);
      s.lows.push(Number(bar.l) / scale);
      if (s.closes.length > 96) {
        s.closes.shift();
        s.highs.shift();
        s.lows.shift();
      }
    }
    for (const fill of batch.fills) {
      pending.delete(fill.symbol);
      if (fill.status === 'filled') getSeries(fill.symbol).lastTradeSeq = batch.seq;
    }
    if (state.warmingUp) return [];

    const quoteScale = 10 ** state.hello.capital.quote_scale;
    const equity = Number(state.equity) / quoteScale;
    const cash = Number(state.cash) / quoteScale;
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const held = new Map<string, { qty: bigint; value: number; avgCost: number }>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty === 0n) continue;
      const value = Number(state.value(symbol, pos.qty)) / quoteScale;
      const cost = Number(pos.cost) / quoteScale;
      held.set(symbol, { qty: pos.qty, value, avgCost: value > 0 ? cost / value : 1 });
      const s = getSeries(symbol);
      const price = s.closes[s.closes.length - 1] ?? 0;
      if (price > s.peakSinceEntry) s.peakSinceEntry = price;
    }

    const sellAll = (symbol: string, slippageBps: number) => {
      const h = held.get(symbol);
      if (!h || pending.has(symbol) || orders.length >= maxOrders) return;
      orders.push({ side: 'sell', symbol, qty: h.qty, max_slippage_bps: slippageBps });
      pending.add(symbol);
      getSeries(symbol).peakSinceEntry = 0;
    };

    // Portfolio brake: well inside the 25% max-drawdown guardrail.
    if (drawdown > DD_HALT && held.size > 0) {
      haltUntilSeq = batch.seq + HALT_BARS;
      for (const symbol of [...held.keys()].sort()) sellAll(symbol, 400);
      return orders;
    }

    // ---- exits: stops, trailing stops, trend breaks
    const exited = new Set<string>();
    for (const symbol of [...held.keys()].sort()) {
      const s = getSeries(symbol);
      const h = held.get(symbol)!;
      const price = s.closes[s.closes.length - 1];
      if (price === undefined || s.closes.length < 4) continue;
      const atr = atrPct(s);
      const pnlFrac = 1 / h.avgCost - 1; // value/cost - 1, via avgCost=cost/value
      const stopDist = Math.max(0.07, 3 * atr);
      const trailDist = Math.max(0.055, 2.5 * atr);
      const fromPeak = s.peakSinceEntry > 0 ? price / s.peakSinceEntry - 1 : 0;
      const fast = ema(s.closes.slice(-36), 6);
      const slow = ema(s.closes.slice(-48), 18);
      const trendBreak = fast < slow * 0.996 && rsi(s.closes) < 45;
      if (pnlFrac < -stopDist) {
        sellAll(symbol, 400);
        exited.add(symbol);
      } else if (pnlFrac > 0.02 && fromPeak < -trailDist) {
        sellAll(symbol, 300);
        exited.add(symbol);
      } else if (trendBreak && pnlFrac < 0.03 && batch.seq - s.lastTradeSeq >= 6) {
        sellAll(symbol, 250);
        exited.add(symbol);
      }
    }
    if (batch.seq < haltUntilSeq) return orders;

    // ---- regime from breadth + median drift
    const signals: Signal[] = [];
    let aboveSlow = 0;
    let counted = 0;
    const drifts: number[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (!s || s.closes.length < 4) continue;
      counted++;
      if (s.closes[s.closes.length - 1]! > ema(s.closes.slice(-48), 18)) aboveSlow++;
      drifts.push(ret(s.closes, Math.min(24, s.closes.length - 1)));
      const sig = signal(symbol, s);
      if (sig) signals.push(sig);
    }
    if (counted === 0) return orders;
    const breadth = aboveSlow / counted;
    drifts.sort((a, b) => a - b);
    const medianDrift = drifts[Math.floor(drifts.length / 2)]!;
    const regime = breadth >= 0.5 && medianDrift > -0.02 ? 'on' : breadth <= 0.28 || medianDrift < -0.08 ? 'off' : 'neutral';
    let exposure = EXPOSURE[regime];
    if (drawdown > DD_BRAKE) exposure *= 0.5;

    // ---- target book: top positive scorers, vol-inverse weights
    const ranked = signals
      .filter((sig) => sig.score > 0.25 && !exited.has(sig.symbol))
      .filter((sig) => regime !== 'off' || sig.dip || held.has(sig.symbol))
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, MAX_HOLDINGS);
    const rawWeight = new Map<string, number>();
    let rawSum = 0;
    for (const sig of ranked) {
      const w = Math.max(0.05, sig.score) / Math.max(sig.atr, 0.006);
      rawWeight.set(sig.symbol, w);
      rawSum += w;
    }
    const target = new Map<string, number>(); // symbol -> target value (quote)
    if (rawSum > 0) {
      for (const sig of ranked) {
        target.set(sig.symbol, Math.min(WEIGHT_CAP * equity, (exposure * equity * rawWeight.get(sig.symbol)!) / rawSum));
      }
    }

    // Trim holdings that fell out of the book or are far over target.
    for (const symbol of [...held.keys()].sort()) {
      if (exited.has(symbol) || pending.has(symbol)) continue;
      const h = held.get(symbol)!;
      const t = target.get(symbol) ?? 0;
      const s = getSeries(symbol);
      if (batch.seq - s.lastTradeSeq < COOLDOWN_BARS && t > 0) continue;
      if (h.value - t > REBALANCE_BAND * equity && h.value > MIN_TRADE_FRAC * equity) {
        if (t <= MIN_TRADE_FRAC * equity) {
          sellAll(symbol, 250);
        } else if (orders.length < maxOrders) {
          const frac = Math.min(1, (h.value - t) / h.value);
          const qty = (h.qty * BigInt(Math.floor(frac * 1e6))) / 1_000_000n;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 250 });
            pending.add(symbol);
          }
        }
      }
    }

    // ---- buys toward target, respecting cash reserve + impact + gates
    let spendable = Math.max(0, cash - (1 - exposure) * equity * 0.5);
    // Sells decided this bar settle next bar; do not spend their proceeds yet.
    for (const sig of ranked) {
      if (orders.length >= maxOrders) break;
      const symbol = sig.symbol;
      if (pending.has(symbol) || sig.chaseBlocked) continue;
      const s = getSeries(symbol);
      if (batch.seq - s.lastTradeSeq < COOLDOWN_BARS) continue;
      const current = held.get(symbol)?.value ?? 0;
      const want = (target.get(symbol) ?? 0) - current;
      if (want < Math.max(REBALANCE_BAND * equity * 0.6, MIN_TRADE_FRAC * equity)) continue;
      if (held.size + orders.filter((o) => o.side === 'buy').length >= state.hello.caps.max_open_positions && !held.has(symbol)) continue;
      const room = Number(state.weightRoom(symbol)) / quoteScale;
      const notional = Math.min(want, spendable, room);
      if (notional < MIN_TRADE_FRAC * equity) continue;
      const notionalUnits = BigInt(Math.floor(notional * quoteScale));
      if (notionalUnits < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      const impact = state.impactBps(symbol, notionalUnits);
      if (impact !== null && impact > IMPACT_GATE_BPS) continue;
      const slippageCap = Math.min(250, Math.max(60, Number(impact ?? 0n) + 50));
      orders.push({ side: 'buy', symbol, notional_quote_units: notionalUnits, max_slippage_bps: slippageCap });
      pending.add(symbol);
      spendable -= notional;
      if (!held.has(symbol)) s.peakSinceEntry = sig.price;
    }
    return orders;
  },
});

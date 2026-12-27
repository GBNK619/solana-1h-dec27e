# Regime-Adaptive Rotation + Dip Harvest

Deterministic paper-trading bot for make.fun `solana-bars-1h`
(competition `u-bryanphan-solana-1h-bar-paper-4f6b32c7`, template
`bars-forward-72h`, ranked by `net_pnl`). Paper money only: no keys, no
network, no randomness, no clock reads — the same bars always produce the
same orders, so the grader's two executions match byte for byte.

## Design

A 72-bar final window is too short for slow signals, and hourly Solana alts
trend in bursts then mean-revert violently. The bot therefore combines a
market-regime exposure dial, a cross-sectional ranking, and hard risk exits:

1. **Regime gate (exposure + cash reserve).** Breadth (share of the 7-symbol
   universe above its EMA18) and median 24h drift classify the market as
   risk-on / neutral / risk-off. Target exposure is ~92% / ~55% / ~20%
   (dip-only when risk-off); the remainder stays in cash. In a falling
   window the cash reserve is what beats buy-and-hold; in a rising one the
   bot is nearly fully deployed.
2. **Ranking (trend + momentum + mean reversion).** Each symbol scores a
   volatility-normalised blend of EMA6/EMA18 trend and 12h momentum, plus a
   bonus for a genuine oversold dip (RSI < 32, z-score < −0.9 vs SMA24, last
   bar no longer free-falling), minus penalties for overbought RSI > 78 and
   for sitting below the slow trend without a dip excuse. Only the top 5
   positive scorers are held, weighted by score ÷ ATR (inverse-volatility
   sizing), each capped at 24% of equity — under the 25% `max_weight_bps`
   cap.
3. **Anti-chase gates.** No new buys when hourly ATR exceeds 4.5%, after a
   >6% single bar, or when estimated pool impact (`impactBps` from the SDK)
   exceeds 120 bps; the slippage cap on each buy is set from that impact
   estimate. Orders fill next bar (1-bar latency), so pending symbols are
   never double-ordered.
4. **Exits and guardrails.** ATR-aware stop-loss (max of 7% / 3×ATR),
   trailing stop once up >2% (max of 5.5% / 2.5×ATR from peak), and a
   trend-break exit (EMA6 < EMA18 by >0.4% with RSI < 45, after a minimum
   hold). A portfolio brake halves exposure beyond 10% drawdown and
   flattens + pauses 12 bars beyond 16% — well inside the 25%
   max-drawdown guardrail. A 5%-of-equity rebalance band, 6-bar per-symbol
   cooldown and a ~0.75%-of-equity minimum trade keep turnover (and the
   10 bps fee + slippage + pool impact) down, while rotation still clears
   the 8-trade minimum comfortably.

All parameters are round numbers chosen a priori; nothing was fitted to the
dev window beyond checking that turnover and fees behaved sanely.

## Dev-window results (honest)

`grade-local` on the kit's dev window (136 hourly bars, 7 symbols; run with
`--driver process` because Docker was unavailable on the build machine —
same bot, same bars, two executions reproduced byte for byte):

| | Net PnL | Return | Trades | Max DD | Exposure | Fees |
|---|---|---|---|---|---|---|
| This bot | **−334.34 USDC** | −3.34% | 55 | 4.04% | 21.4% | 98.44 USDC |
| Buy-and-hold baseline | −869.34 USDC | −8.69% | 7 | 10.92% | 99.3% | 19.14 USDC |

The dev window was a down market: the bot lost money in absolute terms but
beat buy-and-hold by **+535.00 USDC**, met all guardrails (≥8 trades,
drawdown ≤25%), and kept drawdown to 4.04%. The 90% bootstrap interval was
−472.34 .. −193.12 USDC; at 2× fees net PnL would be −432.36 USDC. Win rate
was low (11%) — the edge here came from exposure control and loss cutting,
not from picking winners, and fees/impact on rotation remain the main drag.
The final is a separate, unseen 72h window; in a strongly rising final the
cash reserve and dip discipline will lag a fully-invested book, which is
the deliberate trade for not blowing the drawdown guardrail in a falling
one.

## Usage

The entrypoint is `main.ts` (Node ≥22.18 runs the TypeScript directly). It
imports the vendored SDK from `./vendor/makefun-bars.ts` and speaks the
`agent-fun/bars-replay/v1` line protocol on stdin/stdout via `runBars`.
Grade it locally from the kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this-repo> --driver docker
```

No configuration, environment variables, secrets or network access are used.

Validated locally before submission.

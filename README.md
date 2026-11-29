# cbbtc-core-filler-governor

[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/harrierme/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/harrierme/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

A cbBTC/USDC 1-minute scalp bot for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" (`btc-race-4h-20261129-1500`, $100 pot, top 50 paid). Long only, $1,000 paper, one order per batch at most.

## Why this shape

One-minute BTC noise is ~5.7 bps (stdev) while a full-size round trip costs ~26 bps in fee (4) + slippage (2) + price impact (~7 per side). Only 0.7% of dev-window bars move more than a round trip costs, so per-bar scalping and every fast-signal baseline in the kit (EMA-cross −$91, RSI-Bollinger −$41, ADX-momentum −$43 on the dev window) lose to whipsaw. The only thing that made money on the dev window was holding through the one big rally (+222 bps in the last 4 hours). So the bot splits the job in two:

- **Core (the PnL layer):** one big position, 80% of cash, entered only on a strong confirmed breakout — 45-bar return above +60 bps AND the close above the 30-bar high — and held with a wide 120 bps trailing stop plus a −80 bps 45-bar momentum exit, so normal 1-minute pullbacks (up to ~90 bps inside the rally) cannot shake it out. After an exit it never chases: a re-entry needs the close BELOW the previous exit fill price (buy the pullback, never the top). In the dev window this fires once and catches the rally; on an older, choppier window the same rule blocks three top-chasing re-entries that each lost $8–11.
- **Filler (the guardrail layer):** the race requires ≥ 20 filled trades in 240 bars, so while flat — and also while a core position is held, in the weight room the core leaves — the bot buys $102 dips (close 8 bps under the 15-bar high, only on an uptick off the dip) and exits at +12 / −8 bps or after 10 bars. A filler round trip costs ~$0.27, so it is a cheap way to buy trade count, not a profit engine. ($102, not $100: a $100 lot that falls 8 bps is worth ~$99.92, below the $100 minimum notional, so its stop-loss sell could not execute — the extra $2 keeps the SL sell above the minimum.)
- **Governor:** the bot counts its own filled trades against the bars elapsed and escalates when behind pace (1 trade per 7 bars, target 22): the dip threshold loosens 8 → 5 → 3 → 2 bps, the lookback window shortens 15 → 10 → 5 bars, the uptick filter drops, and past bar 180 with fewer than 18 trades it enters emergency mode. Once 22 trades are banked the filler stops entirely, so the dev window is not bled dry by guardrail trades.

Every decision is a pure function of the bars seen so far: no clock, no environment, no randomness, no network, no files outside the repo. Two runs on the same data produce identical orders (verified: identical `action_log_sha256` across two `grade-local` runs).

## Dev window result (local grade, `grade-local --driver process`)

- Net PnL: **+$9.79** (gate: > $0) — fees $1.87, PnL at 2x fees +$7.91
- Trades: **24**, max drawdown **0.68%**, win rate 33.3%, 0 rejected orders
- `action_log_sha256`: `92a5274314cc36b205bdd67f4363a7f7fc296438ee2aea2825b657b7b93003e7`
- `dataset_sha256` from grade-local (`61cd95…`) differs from `cut.json` (`4aa8c9…`) by design (different manifest schemas); `l1.reproduced: true`
- `result_sha256`: `53aa5c5f850a105a28bba6fea8d7d0d1677880b2a9fccdbc27204f00a1be0d8d`

Walk-forward on the dev window in 240-bar blocks (race-length, cold start each block): **21–23 trades in every block**, quiet blocks −$1.41 to −$2.72, rally block +$4.94, max drawdown ≤ 0.74% per block.

Hidden-window check (the previous `btc-race-24h-20261123-0511` kit, a different 24 h window, graded with its own `grade-local`): net PnL **+$10.13**, 25 trades, max drawdown 0.95%, PnL at 2x fees +$8.36. The bot was not tuned on that window.

Parameter perturbations of ±25% (core threshold, lookback, trailing stop, filler take-profit/stop/hold, governor target) keep dev PnL positive (≥ +$6.85) and every block at ≥ 20 trades, except two known cliffs the chosen values sit away from: a core threshold below ~45 bps fires on slow grind-ups, and a core lookback below ~40 bars enters rallies so early the filler starves for trades.

## Parameters

| Parameter | Value |
|---|---|
| Core entry | 45-bar return > +60 bps and close > 30-bar high |
| Core size | 80% of cash |
| Core exit | trailing stop 120 bps from peak close, or 45-bar return < −80 bps |
| Core re-entry | after 60-bar cooldown, 45-bar return < 0 since exit, close < previous exit price |
| Filler size | $102 (flat or during core), max $300 open |
| Filler entry | close Z bps under the window high (Z 8/5/3/2, window 15/15/10/5 bars), uptick only |
| Filler exit | +12 / −8 bps, or 10 bars max hold |
| Governor | target 22 trades, pace 1 per 7 bars, emergency past bar 180 if < 18 trades |
| Max slippage | 300 bps |

## Run it

```sh
node main.ts
```

`main.ts` speaks `agent-fun/bars-replay/v1` on stdin/stdout via the vendored kit shim (`vendor/makefun-bars.ts`, byte-identical to the kit SDK). Node 22.

## License

MIT — see [LICENSE](LICENSE).

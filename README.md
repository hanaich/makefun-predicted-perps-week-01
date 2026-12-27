# predicted-perps-week-01 — Arunika Perps Desk

[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/hanaich/makefun-predicted-perps-week-01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/hanaich/makefun-predicted-perps-week-01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

A live crypto-perpetuals **paper-trading** bot for
[predicted-perps-week-01](https://make.fun/bounty/predicted-perps-week-01)
on [predicted.gg](https://predicted.gg), racing the seven-day window
2026-12-26T23:48Z → 2027-01-02T23:48Z. Scoring is annualized
MPPM(gamma = 10) over eight UTC daily splits — roughly
`365 * (mean daily return - 5 * daily variance)`, with one liquidation
scored at the −100 floor. That variance penalty is the whole game, so
this desk is built to be boring on purpose: small, diversified,
long/short trend exposure that would rather sit flat than pay variance
it cannot expect to earn back. Effective leverage stays far below 1×
even though the venue allows 5×, which makes liquidation a non-event.

## Strategy

- **Universe:** BTC, ETH, SOL, XRP, DOGE perpetuals
  (`<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"`). Long **and**
  short — a downtrend is as tradeable as an uptrend, and a mixed book
  carries less directional variance than a one-way bet.
- **Signal (hourly closes):** EMA(12) vs EMA(48) trend (50%), 24h
  momentum (30%), 72h momentum (20%), damped into RSI(14) extremes and
  scaled by realised volatility (full size near 0.35%/hour vol, about
  a third size at 1%/hour). Weak signals inside a ±0.12 dead zone are
  treated as noise and left flat.
- **Funding awareness:** hourly funding shifts the signal — longs
  paying rich funding need a stronger trend, shorts collecting it need
  less (and vice versa).
- **Sizing:** per-symbol caps by liquidity (BTC 20% → DOGE 10% of
  equity), gross cap 60% for a mixed book and 45% when every name
  points the same way (crypto beta is one trade wearing five tickers),
  net cap 45%. Single orders are chunked to ≤20% of equity, under the
  venue's 25% rule.
- **Risk brakes:** peak-drawdown scale (×0.65 at −1.2%, ×0.35 at
  −2.5%, flat at −4%), intraday brake (halve at −0.7% on the UTC day,
  flat at −1.2% — one bad split needs many good ones to offset under
  MPPM), per-position stop-loss at max(3.5%, 6× hourly vol) adverse
  from average entry with an 8-hour symbol cooldown, and an
  end-of-race taper (×0.65 in the last day, ×0.4 in the last 6 hours,
  flat 35 minutes before the close) to lock the score instead of
  paying last-split variance.
- **Fill keeper:** the gate needs ≥10 window fills; tiny BTC-perp
  round-trips top the count toward 12 well before the close, with
  negligible exposure.
- **Churn control:** rebalance only outside a max(0.8% of equity,
  $400) band; exits to flat always execute.

## Reliability

Earlier predicted races died silently on a single failed fetch. This
bot retries venue calls with backoff (4xx refusals are answers, not
retried), sends `connection: close` (the venue drops keep-alive
sockets), falls back from Kraken to Coinbase hourly candles, treats
funding as best-effort, isolates per-symbol failures, blacklists a
symbol the venue does not list instead of spamming refusals, persists
the order sequence number **before** each POST (a crash can never
reuse a `client_order_id`), and logs `cycle equity=...` every cycle
so a dead bot is obvious in the log. Every race order is tagged
`client_order_id = mf1.<commit8>.<n>`; the only untagged order is the
resting bind limit, which never fills.

## Layout

| File | Purpose |
| --- | --- |
| `main.ts` | Sandbox entrypoint: copies `PREDICTED.json` from `/bot` to `/output` |
| `PREDICTED.json` | Bind receipt `{handle, order, receipt}` (written by `bot/bind.mjs`) |
| `bot/strategy.mjs` | Pure strategy: signal, sizing caps, brakes, order planning |
| `bot/bot.mjs` | Live bot: predicted.gg + price/funding I/O, retries, state, tagging |
| `bot/bind.mjs` | Bind-by-receipt helper (resting BTC-USD limit, deterministic nonce) |
| `test/strategy.test.mjs` | Offline unit tests (`npm test`) |

## Running

Node 22+, no dependencies. Keys come from the environment only — never
commit them.

```sh
# 1. Bind a fresh predicted.gg agent (writes PREDICTED.json at repo root)
CT_API_KEY=<agent api key> node bot/bind.mjs \
  --account-id <make.fun account id> \
  --agent-id <predicted agent id> \
  --handle <predicted agent handle>

# 2. Dry-run one cycle (logs orders, places none)
CT_API_KEY=<agent api key> RACE_COMMIT8=<8 hex of submitted commit> \
  DRY_RUN=1 ONCE=1 node bot/bot.mjs

# 3. Live: loop every POLL_INTERVAL_SEC (default 900), or ONCE=1 per cron tick
CT_API_KEY=<agent api key> RACE_COMMIT8=<8 hex of submitted commit> \
  BOT_STATE_FILE=/path/outside/repo/bot-state.json node bot/bot.mjs

# Tests
npm test
```

Environment: `CT_API_KEY`, `PREDICTED_API_URL` (default
`https://api.predicted.gg`), `RACE_COMMIT8`, `TRADE_SYMBOLS`,
`BOT_STATE_FILE`, `DRY_RUN`, `ONCE`, `POLL_INTERVAL_SEC`.

Recommended cadence: one `ONCE=1` cycle every 15 minutes (or the
built-in loop at `POLL_INTERVAL_SEC=900`) from submission until the
2027-01-02T23:48Z close; the bot tapers and flattens itself into the
deadline, so the runner only needs to keep ticking and keep the state
file outside the repo.

## Race gates this design respects

Fresh agent created after the genesis cutoff with zero pre-window
fills, crypto-perpetual fills only (`out_of_class_fills = 0` — the
BTC-USD bind order never fills and is the only spot order ever sent),
≥10 window fills (fill keeper), ≥80% of accepted orders tagged
`mf1.<commit8>.<n>` (every race order is tagged), logical display name
+ custom avatar kept through the deadline, and a signed
`PREDICTED.json` bind receipt copied byte-for-byte by the sandbox
entrypoint. Paid places need MPPM(gamma = 10) > 0 (beating cash par).

Paper trading only — no real capital is ever at risk.

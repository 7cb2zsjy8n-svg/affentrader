# Deriv forex, metals and indices — 2026-11-30

Deriv is a keyless fifth market-data source for **25 forex pairs, 4 spot metals and 12 OTC stock indices**, with symbol identities such as `DRV:frxEURUSD`, `DRV:frxXAUUSD` and `DRV:OTC_SPC`. It does not replace or merge with `YF:` symbols. The idea comes from the open-source TradeX project; the implementation here is independent and follows the public Deriv WebSocket protocol.

## Coverage contract

| Surface | Behavior |
| --- | --- |
| Source | One browser WebSocket to `wss://api.derivws.com/trading/v1/options/ws/public`, no account or key. Prices are **Deriv's own OTC/CFD quotes**, not exchange, interbank or index-calculation data. Candles carry **no volume**. |
| Instruments | Static catalog from Deriv's `active_symbols` (forex, commodities/metals, indices). Deriv's synthetic random-number indices (Volatility, Boom/Crash, Step, Jump, baskets) are rejected by symbol validation because they are not markets. |
| Charts | Native granularities 1, 2, 3, 5, 10, 15, 30 minutes, 1, 2, 4, 8 hours and 1 day. Other intervals (45m, 3h, weekly, monthly) aggregate the largest dividing granularity; a partial oldest bucket is dropped. Second and tick intervals are rejected. |
| History | Backward windows of at most 1,000 candles, up to four requests at once, until the requested count, Deriv's retention of about one year, or four days without candles (weekends). |
| Live updates | One `ticks_history … subscribe` per charted symbol and native granularity. Each update replaces the forming native candle; aggregated intervals are recomputed from the native candles in that bucket. A bar emits its close event once a native candle starts in a later bucket. |
| Watchlist | One daily-candle subscription per watched symbol (charted and watchlist symbols, at most 100). Price is the latest close (Deriv midpoint), change compares with the previous UTC daily close, range is the current UTC day (`Session`). |
| Reconnects | Bounded exponential retry (1–30 s), keep-alive ping every 30 s, subscriptions restored after reconnect. A reconnect invalidates loaded histories so charts reload instead of showing a silent gap. |
| Pine / strategy | Pine metadata: forex, commodity or index type, `Etc/UTC`, 24x5 session, tick size from the instrument's decimals. The strategy tester loads Deriv history with an explicit OTC/no-volume warning. |
| Alerts | Browser alerts work while the tab is open. Server-side rules reject `DRV:` symbols because the server has no Deriv stream. |
| Orderflow | No trades, depth, footprint, delta or volume profile; volume studies read zero. |

The app's Content-Security-Policy allows `wss://api.derivws.com`. Search shows Deriv rows under *All markets*, *Forex* (pairs and metals) and *Indices*; Deriv is enabled by default, also for search preferences and workspace backups saved before it existed, while an explicit opt-out is kept.

## Verification

- `tests/deriv-feed.test.ts` (12 tests): symbol validation including rejected synthetic indices, catalog integrity, description and icons, granularity planning, candle parsing, windowed history with stop conditions and the one-year floor, aggregation, client request/response/error/timeout, subscription restore after reconnect and `forget` on stop, a `MarketService` run with daily quotes, history, live bars and close events, search-preference migration, and server-alert rejection.
- Full suite: 303 files / 2,978 tests passed; TypeScript passed; no new Biome warnings.
- Actual browser check against the live Deriv endpoint: symbol search finds *Gold/USD · Deriv · OTC*; the 15-minute chart loads history from 27 November, the price updates live, the quote panel shows the midpoint and the session change, and the footer reads `DERIV / OTC PRICES · NO VOLUME`.

Open: no server-side Deriv alerts; the instrument catalog is static and must be refreshed if Deriv adds or removes markets.

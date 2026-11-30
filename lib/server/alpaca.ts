import { HttpError } from "./security";
import { validAlpacaCredentials, alpacaError, parseIexOhlcv, parseIexTrade, SIP_HISTORY_DELAY_MS, IEX_SNAPSHOT_LIMIT, type AlpacaCredentials, type IexSnapshot } from "@/lib/market/alpaca";
import { IEX_TICKER } from "@/lib/symbolId";

/**
 * Optional deployment credentials. They stay in the server environment and are used only when a request carries no
 * session credentials. `ALPACA_*` takes precedence over the official SDK names `APCA_*`.
 */
export function serverAlpacaCredentials(env: Record<string, string | undefined> = process.env): AlpacaCredentials | null {
  const value = { key: (env.ALPACA_API_KEY_ID ?? env.APCA_API_KEY_ID ?? "").trim(), secret: (env.ALPACA_API_SECRET_KEY ?? env.APCA_API_SECRET_KEY ?? "").trim() };
  return validAlpacaCredentials(value) ? value : null;
}

/** Session credentials win; a request without any falls back to the deployment's credentials. */
export function resolveAlpacaCredentials(supplied: unknown, server: AlpacaCredentials | null = serverAlpacaCredentials()): AlpacaCredentials | null {
  if (supplied === undefined || supplied === null) return server;
  return validAlpacaCredentials(supplied) ? supplied : null;
}

const headers = (credentials: AlpacaCredentials) => ({ "APCA-API-KEY-ID": credentials.key, "APCA-API-SECRET-KEY": credentials.secret });

/** Fixed read-only stock bars endpoint. SIP history uses a delayed cutoff. */
export async function alpacaBarsRequest(input: unknown, fetcher: typeof fetch = fetch, server: AlpacaCredentials | null = serverAlpacaCredentials()) {
  if (!input || typeof input !== "object") throw new HttpError(400, "Invalid IEX request.");
  const q = input as Record<string, unknown>;
  const credentials = resolveAlpacaCredentials(q.credentials, server);
  if (!credentials || typeof q.ticker !== "string" || !IEX_TICKER.test(q.ticker) || !["1Min", "1Day"].includes(String(q.timeframe)) || typeof q.end !== "number" || !Number.isFinite(q.end) || q.end < Date.UTC(2016, 0, 1) || q.end > Date.now() + 60_000 || typeof q.limit !== "number" || !Number.isInteger(q.limit) || q.limit < 1 || q.limit > 10_000 || q.pageToken !== undefined && (typeof q.pageToken !== "string" || q.pageToken.length > 4096)) throw new HttpError(400, "Invalid IEX history parameters or credentials.");
  const feed = q.feed ?? "iex";
  if (feed !== "iex" && feed !== "sip") throw new HttpError(400, "Unknown Alpaca history feed.");
  const end = feed === "sip" ? Math.min(q.end, Date.now() - SIP_HISTORY_DELAY_MS) : q.end;
  const query = new URLSearchParams({ symbols: q.ticker, timeframe: String(q.timeframe), start: "2016-01-01T00:00:00Z", end: new Date(end).toISOString(), limit: String(q.limit), feed, adjustment: "raw", sort: "desc" });
  if (q.pageToken) query.set("page_token", String(q.pageToken));
  let response: Response;
  try { response = await fetcher(`https://data.alpaca.markets/v2/stocks/bars?${query}`, { headers: headers(credentials), cache: "no-store", signal: AbortSignal.timeout(20_000), redirect: "error" }); }
  catch { throw new HttpError(503, "Alpaca stock history could not be reached."); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError([401, 403, 429].includes(response.status) ? response.status : 503,
      feed === "sip" && response.status === 403 ? "Alpaca denied SIP history access. Check your credentials and data permissions." : alpacaError(response.status));
  }
  let body: { bars?: Record<string, unknown[]>; next_page_token?: unknown };
  try { body = await response.json(); } catch { throw new HttpError(502, "Invalid IEX history response."); }
  if (!body || typeof body !== "object" || !body.bars || !Array.isArray(body.bars[q.ticker]) && body.bars[q.ticker] !== undefined) throw new HttpError(502, "Invalid IEX history response.");
  const bars = (body.bars[q.ticker] ?? []).map(parseIexOhlcv).filter(bar => bar !== null)
    .filter(bar => feed !== "sip" || bar.time <= end);
  return { bars, nextPage: typeof body.next_page_token === "string" ? body.next_page_token : null };
}

/**
 * Fixed read-only IEX snapshot endpoint for the polling connection. Only validated trade/minute/daily fields leave the
 * server; quotes, conditions and raw upstream bodies are dropped.
 */
export async function alpacaSnapshotsRequest(input: unknown, fetcher: typeof fetch = fetch, server: AlpacaCredentials | null = serverAlpacaCredentials()): Promise<{ snapshots: Record<string, IexSnapshot> }> {
  if (!input || typeof input !== "object") throw new HttpError(400, "Invalid IEX snapshot request.");
  const q = input as Record<string, unknown>;
  const credentials = resolveAlpacaCredentials(q.credentials, server);
  const tickers = Array.isArray(q.tickers) ? [...new Set(q.tickers)] : [];
  if (!credentials || !tickers.length || tickers.length > IEX_SNAPSHOT_LIMIT || tickers.some(ticker => typeof ticker !== "string" || !IEX_TICKER.test(ticker))) throw new HttpError(400, "Invalid IEX snapshot parameters or credentials.");
  const query = new URLSearchParams({ symbols: tickers.join(","), feed: "iex" });
  let response: Response;
  try { response = await fetcher(`https://data.alpaca.markets/v2/stocks/snapshots?${query}`, { headers: headers(credentials), cache: "no-store", signal: AbortSignal.timeout(10_000), redirect: "error" }); }
  catch { throw new HttpError(503, "Alpaca stock snapshots could not be reached."); }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError([401, 403, 429].includes(response.status) ? response.status : 503, alpacaError(response.status));
  }
  let body: unknown;
  try { body = await response.json(); } catch { throw new HttpError(502, "Invalid IEX snapshot response."); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new HttpError(502, "Invalid IEX snapshot response.");
  const snapshots: Record<string, IexSnapshot> = {};
  for (const ticker of tickers as string[]) {
    const raw = (body as Record<string, unknown>)[ticker];
    if (!raw || typeof raw !== "object") continue;
    const value = raw as Record<string, unknown>;
    const trade = value.latestTrade && typeof value.latestTrade === "object" ? parseIexTrade({ ...value.latestTrade, T: "t", S: ticker }) : null;
    const minute = parseIexOhlcv(value.minuteBar), daily = parseIexOhlcv(value.dailyBar), previous = parseIexOhlcv(value.prevDailyBar);
    snapshots[ticker] = {
      trade: trade ? { price: trade.price, quantity: trade.quantity, time: trade.time, id: trade.id } : null,
      minute, daily, previousClose: previous?.close ?? null,
    };
  }
  return { snapshots };
}

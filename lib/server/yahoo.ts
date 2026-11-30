import {
  parseChart,
  parseSearch,
  parseSpark,
  type YahooChart,
  type YahooQuote,
  type YahooSearchHit,
} from "@/lib/market/yahoo";
import { isYahooTicker } from "@/lib/symbolId";
import { logError } from "./logger";
import { nasdaqChart, nasdaqEligible, nasdaqQuote } from "./nasdaq";

const HOSTS = ["https://query1.finance.yahoo.com", "https://query2.finance.yahoo.com"];
const HEADERS = { "user-agent": "Mozilla/5.0 (compatible; affentrader/1.0)", accept: "application/json" };
export const YAHOO_INTERVALS = ["1m", "2m", "5m", "15m", "30m", "60m", "90m", "1h", "1d", "5d", "1wk", "1mo", "3mo"];
const MAX_SPAN_SECONDS = 60 * 365 * 86_400;

const cache = new Map<string, { at: number; value: unknown }>();
const inflight = new Map<string, Promise<unknown>>();
function remember<T>(key: string, ttl: number, value: T): T {
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 300) cache.delete(cache.keys().next().value!);
  return value;
}
function recall<T>(key: string, ttl: number): T | undefined {
  const hit = cache.get(key);
  return hit && Date.now() - hit.at < ttl ? (hit.value as T) : undefined;
}
async function coalesce<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = task();
  inflight.set(key, promise);
  try {
    return await promise;
  } finally {
    inflight.delete(key);
  }
}
export function clearYahooCache() {
  cache.clear();
  inflight.clear();
  yahooDownUntil = 0;
}

/** Yahoo transport or HTTP failure (not an unknown symbol or a validation error). */
export class YahooUnavailableError extends Error {}
/** After a Yahoo failure, eligible US tickers go straight to Nasdaq for this long instead of waiting on Yahoo again. */
export const YAHOO_COOLDOWN_MS = 60_000;
let yahooDownUntil = 0;
export const yahooCoolingDown = (now = Date.now()) => now < yahooDownUntil;

async function getJson(path: string, fetcher: typeof fetch): Promise<unknown> {
  let last: unknown;
  for (const host of HOSTS) {
    try {
      const response = await fetcher(`${host}${path}`, {
        headers: HEADERS,
        signal: AbortSignal.timeout(12_000),
        cache: "no-store",
      });
      if (response.ok) return await response.json();
      // Yahoo answers unknown symbols with 404 plus a JSON error body.
      if (response.status === 404) {
        const body = await response.json().catch(() => null);
        return body ?? { chart: { error: { description: "Symbol not found." } } };
      }
      await response.body?.cancel().catch(() => {});
      last = new Error(`Yahoo Finance responded with HTTP ${response.status}`);
    } catch (error) {
      last = error;
    }
  }
  yahooDownUntil = Date.now() + YAHOO_COOLDOWN_MS;
  throw new YahooUnavailableError(last instanceof Error ? last.message : "Yahoo Finance is unavailable.");
}

/**
 * Runs the Yahoo request and, for plain US tickers, answers from Nasdaq when Yahoo is unavailable or cooling down.
 * If Nasdaq fails as well, the original Yahoo error is reported.
 */
async function withNasdaqFallback<T>(ticker: string, yahoo: () => Promise<T>, nasdaq: () => Promise<T>): Promise<T> {
  if (!nasdaqEligible(ticker)) return yahoo();
  if (yahooCoolingDown()) {
    try { return await nasdaq(); } catch { return yahoo(); }
  }
  try {
    return await yahoo();
  } catch (error) {
    if (!(error instanceof YahooUnavailableError)) throw error;
    try { return await nasdaq(); }
    catch (fallback) { logError("yahoo.nasdaqFallback.error", fallback, { ticker }); throw error; }
  }
}

export class YahooValidationError extends Error {}

export interface ChartRequest {
  ticker: string;
  interval: string;
  period1: number;
  period2: number;
  extended: boolean;
}

export function validateChartRequest(r: ChartRequest, now = Date.now() / 1000): void {
  if (!isYahooTicker(r.ticker)) throw new YahooValidationError("Invalid symbol.");
  if (!YAHOO_INTERVALS.includes(r.interval)) throw new YahooValidationError("Unsupported interval.");
  if (!Number.isFinite(r.period1) || !Number.isFinite(r.period2) || r.period1 < 0 || r.period2 <= r.period1)
    throw new YahooValidationError("Invalid time window.");
  if (r.period2 - r.period1 > MAX_SPAN_SECONDS) throw new YahooValidationError("Time window is too long.");
  if (r.period2 > now + 2 * 86_400) throw new YahooValidationError("Time window is in the future.");
}

export async function yahooChart(r: ChartRequest, fetcher: typeof fetch = fetch, fallbackFetcher: typeof fetch = fetcher): Promise<YahooChart> {
  validateChartRequest(r);
  const key = `chart:${JSON.stringify(r)}`;
  const hit = recall<YahooChart>(key, 15_000);
  if (hit) return hit;
  return coalesce(key, () => withNasdaqFallback(r.ticker, () => yahooChartRequest(r, key, fetcher),
    async () => remember(key, 15_000, await nasdaqChart(r, fallbackFetcher))));
}

async function yahooChartRequest(r: ChartRequest, key: string, fetcher: typeof fetch): Promise<YahooChart> {
  const daily = ["1d", "5d", "1wk", "1mo", "3mo"].includes(r.interval);
  const params = new URLSearchParams({
    interval: r.interval,
    period1: String(Math.floor(r.period1)),
    period2: String(Math.floor(r.period2)),
    includePrePost: String(r.extended && !daily),
    events: daily ? "div|split" : "",
  });
  if (!daily) params.delete("events");
  const json = await getJson(`/v8/finance/chart/${encodeURIComponent(r.ticker)}?${params}`, fetcher);
  return remember(key, 15_000, parseChart(json));
}

const SPARK_BATCH = 20;

export async function yahooSpark(tickers: string[], fetcher: typeof fetch = fetch, fallbackFetcher: typeof fetch = fetcher): Promise<Record<string, YahooQuote>> {
  const valid = [...new Set(tickers)].filter(isYahooTicker);
  if (!valid.length) return {};
  const merged: Record<string, YahooQuote> = {};
  for (let i = 0; i < valid.length; i += SPARK_BATCH) {
    const chunk = valid.slice(i, i + SPARK_BATCH);
    const key = `spark:${chunk.join(",")}`;
    const hit = recall<Record<string, YahooQuote>>(key, 5_000);
    if (hit) {
      Object.assign(merged, hit);
      continue;
    }
    const parsed = await coalesce(key, async () => remember(key, 5_000, await sparkChunk(chunk, fetcher, fallbackFetcher)));
    Object.assign(merged, parsed);
  }
  return merged;
}

async function nasdaqQuotes(tickers: string[], fetcher: typeof fetch): Promise<Record<string, YahooQuote>> {
  const out: Record<string, YahooQuote> = {};
  for (let i = 0; i < tickers.length; i += 4)
    await Promise.all(tickers.slice(i, i + 4).map(async ticker => { try { out[ticker] = await nasdaqQuote(ticker, fetcher); } catch { /* Missing quotes stay absent. */ } }));
  return out;
}

/** One spark batch; plain US tickers fall back to Nasdaq quotes while Yahoo is unavailable. */
async function sparkChunk(chunk: string[], fetcher: typeof fetch, fallbackFetcher: typeof fetch): Promise<Record<string, YahooQuote>> {
  const yahoo = async (list: string[]) =>
    parseSpark(await getJson(`/v8/finance/spark?${new URLSearchParams({ symbols: list.join(","), range: "1d", interval: "5m" })}`, fetcher));
  const eligible = chunk.filter(nasdaqEligible);
  if (yahooCoolingDown() && eligible.length) {
    const out = await nasdaqQuotes(eligible, fallbackFetcher);
    const rest = chunk.filter(ticker => !out[ticker]);
    if (rest.length) {
      try { Object.assign(out, await yahoo(rest)); }
      catch (error) { if (!Object.keys(out).length) throw error; }
    }
    return out;
  }
  try {
    return await yahoo(chunk);
  } catch (error) {
    if (!(error instanceof YahooUnavailableError) || !eligible.length) throw error;
    const out = await nasdaqQuotes(eligible, fallbackFetcher);
    if (!Object.keys(out).length) throw error;
    return out;
  }
}

export async function yahooSearch(query: string, fetcher: typeof fetch = fetch): Promise<YahooSearchHit[]> {
  const q = query.trim().slice(0, 40);
  if (!q) return [];
  const key = `search:${q.toLowerCase()}`;
  const hit = recall<YahooSearchHit[]>(key, 300_000);
  if (hit) return hit;
  return coalesce(key, async () => {
    const params = new URLSearchParams({ q, quotesCount: "15", newsCount: "0" });
    return remember(key, 300_000, parseSearch(await getJson(`/v1/finance/search?${params}`, fetcher)));
  });
}

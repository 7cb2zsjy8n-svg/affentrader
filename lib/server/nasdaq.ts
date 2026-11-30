import type { OHLCV } from "@/types/trading";
import type { YahooChart, YahooMeta, YahooQuote } from "@/lib/market/yahoo";
import { aggregateBars } from "@/lib/market/aggregation";

/**
 * Keyless fallback for US-listed stocks and ETFs when Yahoo Finance is unavailable. Nasdaq's public quote API serves
 * ten years of unadjusted daily bars, the current session's minute prices with share volume, and a quote summary.
 * Only plain tickers are eligible; indices, forex, futures and non-US listings keep Yahoo as their only source.
 */
const BASE = "https://api.nasdaq.com/api/quote";
const HEADERS = {
  "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  accept: "application/json, text/plain, */*",
  origin: "https://www.nasdaq.com",
  referer: "https://www.nasdaq.com/",
};
const NASDAQ_TICKER = /^[A-Z]{1,5}$/;
type AssetClass = "stocks" | "etf";
const DAY_MS = 86_400_000;

export function nasdaqEligible(ticker: string): boolean { return NASDAQ_TICKER.test(ticker); }

export class NasdaqUnavailableError extends Error {}

const cache = new Map<string, { at: number; value: unknown }>();
const inflight = new Map<string, Promise<unknown>>();
const classes = new Map<string, AssetClass>();
export function clearNasdaqCache() { cache.clear(); inflight.clear(); classes.clear(); }
async function memo<T>(key: string, ttl: number, task: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value as T;
  const running = inflight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const promise = task().then(value => {
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 300) cache.delete(cache.keys().next().value!);
    return value;
  });
  inflight.set(key, promise);
  try { return await promise; } finally { inflight.delete(key); }
}

/** "$1,234.56", "716.70", "54,285,260" → number; "N/A", "" and malformed values → NaN. */
export function nasdaqNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value !== "string") return Number.NaN;
  const clean = value.replace(/[$,%\s]/g, "");
  return /^[+-]?\d+(\.\d+)?$/.test(clean) ? Number(clean) : Number.NaN;
}

/** UTC offset of New York in minutes (-300 in winter, -240 in summer) at `time`. */
export function newYorkOffsetMinutes(time: number): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(time);
  const get = (type: string) => Number(parts.find(part => part.type === type)?.value);
  const local = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return Math.round((local - Math.floor(time / 60_000) * 60_000) / 60_000);
}
/** Epoch ms of a New York wall-clock time. */
export function newYorkTime(year: number, month: number, day: number, hour: number, minute: number): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - newYorkOffsetMinutes(guess) * 60_000;
  return guess - newYorkOffsetMinutes(first) * 60_000;
}

async function getData(path: string, fetcher: typeof fetch): Promise<Record<string, unknown> | null> {
  let response: Response;
  try { response = await fetcher(`${BASE}/${path}`, { headers: HEADERS, cache: "no-store", signal: AbortSignal.timeout(10_000), redirect: "error" }); }
  catch { throw new NasdaqUnavailableError("Nasdaq could not be reached."); }
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new NasdaqUnavailableError(`Nasdaq responded with HTTP ${response.status}.`); }
  let body: unknown;
  try { body = await response.json(); } catch { throw new NasdaqUnavailableError("Invalid Nasdaq response."); }
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  // Unknown symbols (or the wrong asset class) answer HTTP 200 with `data: null`.
  return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
}

/** Tries `stocks`, then `etf` (or the class that worked before) and remembers the match per ticker. */
async function byClass<T>(ticker: string, fetcher: typeof fetch, path: (assetClass: AssetClass) => string, accept: (data: Record<string, unknown>) => T | null): Promise<T> {
  if (!nasdaqEligible(ticker)) throw new NasdaqUnavailableError("Nasdaq fallback covers plain US tickers only.");
  const known = classes.get(ticker);
  for (const assetClass of known ? [known] : ["stocks", "etf"] as AssetClass[]) {
    const data = await getData(path(assetClass), fetcher);
    const value = data ? accept(data) : null;
    if (value !== null) { classes.set(ticker, assetClass); return value; }
  }
  throw new NasdaqUnavailableError(`${ticker} is not available from Nasdaq.`);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "Nov 30, 2026 7:27 AM ET" → epoch ms. */
export function parseNasdaqTimestamp(value: unknown): number | null {
  const match = typeof value === "string" ? /([A-Z][a-z]{2}) (\d{1,2}), (\d{4}) (\d{1,2}):(\d{2}) (AM|PM) ET/.exec(value) : null;
  const month = match ? MONTHS.indexOf(match[1]) : -1;
  if (!match || month < 0) return null;
  const hour = Number(match[4]) % 12 + (match[6] === "PM" ? 12 : 0);
  return newYorkTime(Number(match[3]), month + 1, Number(match[2]), hour, Number(match[5]));
}

export interface NasdaqSummary { name: string; exchange: string; type: "stock" | "etf"; price: number; previousClose: number; high: number; low: number; volume: number; time: number }
export function parseNasdaqInfo(data: Record<string, unknown>, now = Date.now()): NasdaqSummary | null {
  const primary = (data.primaryData ?? {}) as Record<string, unknown>;
  const price = nasdaqNumber(primary.lastSalePrice), change = nasdaqNumber(primary.netChange);
  if (!(price > 0)) return null;
  const range = String(((data.keyStats as Record<string, { value?: unknown }> | undefined)?.dayrange?.value) ?? "").split("-").map(nasdaqNumber).filter(value => value > 0);
  return {
    name: String(data.companyName ?? data.symbol ?? ""),
    exchange: String(data.exchange ?? "Nasdaq"),
    type: String(data.assetClass ?? "").toUpperCase() === "ETF" ? "etf" : "stock",
    price, previousClose: Number.isFinite(change) ? price - change : Number.NaN,
    high: range.length === 2 ? Math.max(...range, price) : price, low: range.length === 2 ? Math.min(...range, price) : price,
    volume: nasdaqNumber(primary.volume),
    time: parseNasdaqTimestamp(primary.lastTradeTimestamp) ?? now,
  };
}
export function parseNasdaqHistory(data: Record<string, unknown>): OHLCV[] | null {
  const rows = (data.tradesTable as { rows?: unknown } | undefined)?.rows;
  if (!Array.isArray(rows)) return null;
  const bars: OHLCV[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const value = row as Record<string, unknown>;
    const date = typeof value.date === "string" ? /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.date) : null;
    const [open, high, low, close, volume] = [value.open, value.high, value.low, value.close, value.volume].map(nasdaqNumber);
    if (!date || ![open, high, low, close].every(price => price > 0) || high < Math.max(open, close) || low > Math.min(open, close)) continue;
    // Same convention as Yahoo daily bars: the regular session's 09:30 New York opening time.
    bars.push({ time: newYorkTime(Number(date[3]), Number(date[1]), Number(date[2]), 9, 30), open, high, low, close, volume: Number.isFinite(volume) && volume >= 0 ? volume : 0 });
  }
  return bars.sort((a, b) => a.time - b.time);
}
export interface NasdaqSession { minutes: OHLCV[]; previousClose: number; regular: [number, number] | null; extended: [number, number] | null }
export function parseNasdaqChart(data: Record<string, unknown>): NasdaqSession | null {
  if (!Array.isArray(data.chart)) return null;
  const minutes: OHLCV[] = [];
  for (const point of data.chart) {
    if (!point || typeof point !== "object") continue;
    const { x, y, w } = point as Record<string, unknown>;
    if (typeof x !== "number" || !Number.isSafeInteger(x) || typeof y !== "number" || !(y > 0)) continue;
    const volume = typeof w === "number" && w >= 0 ? w : 0;
    // One last-sale price per minute: high and low inside the minute are unknown.
    minutes.push({ time: Math.floor(x / 60_000) * 60_000, open: y, high: y, low: y, close: y, volume });
  }
  const window = (a: unknown, b: unknown): [number, number] | null => typeof a === "number" && typeof b === "number" && Number.isSafeInteger(a) && Number.isSafeInteger(b) && a < b ? [a, b] : null;
  return { minutes: [...new Map(minutes.map(bar => [bar.time, bar])).values()].sort((a, b) => a.time - b.time), previousClose: nasdaqNumber(data.chartPrevClose),
    regular: window(data.chartOpenTime, data.chartCloseTime), extended: window(data.chartStartTime, data.chartEndTime) };
}

const ymd = (time: number) => new Date(time).toISOString().slice(0, 10);
export function nasdaqSummary(ticker: string, fetcher: typeof fetch = fetch) {
  return memo(`info:${ticker}`, 5_000, () => byClass(ticker, fetcher, assetClass => `${ticker}/info?assetclass=${assetClass}`, data => parseNasdaqInfo(data)));
}
function nasdaqHistory(ticker: string, from: number, to: number, fetcher: typeof fetch) {
  const params = (assetClass: AssetClass) => new URLSearchParams({ assetclass: assetClass, fromdate: ymd(from), todate: ymd(to), limit: "9999" });
  return memo(`history:${ticker}:${ymd(from)}:${ymd(to)}`, 60_000, () => byClass(ticker, fetcher, assetClass => `${ticker}/historical?${params(assetClass)}`, parseNasdaqHistory));
}
function nasdaqSession(ticker: string, fetcher: typeof fetch) {
  return memo(`chart:${ticker}`, 15_000, () => byClass(ticker, fetcher, assetClass => `${ticker}/chart?assetclass=${assetClass}&charttype=rs`, parseNasdaqChart));
}

/** Groups daily bars into Monday-based weeks or calendar months, stamped with the first trading day (as Yahoo does). */
export function groupDaily(bars: readonly OHLCV[], unit: "week" | "month"): OHLCV[] {
  const groups = new Map<number, OHLCV>();
  for (const bar of bars) {
    const day = new Date(bar.time - 13 * 3_600_000);
    const key = unit === "month" ? Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1) : Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()) - ((day.getUTCDay() + 6) % 7) * DAY_MS;
    const group = groups.get(key);
    groups.set(key, group ? { time: group.time, open: group.open, high: Math.max(group.high, bar.high), low: Math.min(group.low, bar.low), close: bar.close, volume: group.volume + bar.volume } : { ...bar });
  }
  return [...groups.values()];
}

const INTRADAY: Record<string, string> = { "1m": "1m", "2m": "2m", "5m": "5m", "15m": "15m", "30m": "30m", "60m": "1h", "1h": "1h", "90m": "90m" };
export interface NasdaqChartRequest { ticker: string; interval: string; period1: number; period2: number; extended: boolean }

/** Yahoo-shaped chart from Nasdaq data, marked with `meta.source = "nasdaq"`; unadjusted, no dividend/split events. */
export async function nasdaqChart(r: NasdaqChartRequest, fetcher: typeof fetch = fetch, now = Date.now()): Promise<YahooChart> {
  const from = r.period1 * 1000, to = r.period2 * 1000;
  const summary = await nasdaqSummary(r.ticker, fetcher).catch(() => null);
  let bars: OHLCV[];
  let sessions: YahooMeta["sessions"];
  let previousClose = summary?.previousClose ?? Number.NaN;
  if (INTRADAY[r.interval]) {
    const session = await nasdaqSession(r.ticker, fetcher);
    const window = r.extended ? session.extended ?? session.regular : session.regular;
    const minutes = session.minutes.filter(bar => bar.time >= from && bar.time <= to && (!window || bar.time >= window[0] && bar.time < window[1]));
    bars = r.interval === "1m" ? minutes : aggregateBars(minutes, INTRADAY[r.interval]);
    if (session.regular) sessions = { regular: [session.regular], extended: session.extended ? [session.extended] : [] };
    if (Number.isFinite(session.previousClose)) previousClose = session.previousClose;
  } else {
    // Nasdaq keeps ten years of daily history.
    const daily = (await nasdaqHistory(r.ticker, Math.max(from, now - 3_660 * DAY_MS), Math.min(to, now), fetcher)).filter(bar => bar.time >= from - DAY_MS && bar.time <= to);
    bars = ["1wk"].includes(r.interval) ? groupDaily(daily, "week") : ["1mo", "3mo"].includes(r.interval) ? groupDaily(daily, "month") : daily;
  }
  const last = bars.at(-1);
  const meta: YahooMeta = {
    ...(sessions ? { sessions } : {}),
    symbol: r.ticker, name: summary?.name || r.ticker, exchange: summary?.exchange || "Nasdaq", currency: "USD",
    type: summary?.type ?? "stock", timezone: "America/New_York",
    price: summary?.price ?? last?.close ?? Number.NaN, previousClose,
    dayHigh: summary?.high ?? Number.NaN, dayLow: summary?.low ?? Number.NaN, volume: summary?.volume ?? Number.NaN,
    time: summary?.time ?? last?.time ?? now, gmtOffset: newYorkOffsetMinutes(now) * 60,
    source: "nasdaq",
  };
  return { meta, bars, adjClose: bars.map(() => null), events: { dividends: [], splits: [] } };
}

/** Yahoo-shaped quote from Nasdaq's summary, marked with `source = "nasdaq"`. */
export async function nasdaqQuote(ticker: string, fetcher: typeof fetch = fetch): Promise<YahooQuote> {
  const summary = await nasdaqSummary(ticker, fetcher);
  return { price: summary.price, previousClose: summary.previousClose, high: summary.high, low: summary.low, time: summary.time, source: "nasdaq" };
}

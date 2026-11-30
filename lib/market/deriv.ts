import type { OHLCV } from "@/types/trading";
import { aggregateBars } from "./aggregation";
import { bucketStart, parseInterval } from "./intervals";

/**
 * Deriv public market data: forex, spot metals and OTC stock indices over one keyless WebSocket. Prices are Deriv's
 * own OTC/CFD quotes, not exchange or interbank data, and candles carry no volume. Deriv's synthetic random-number
 * indices are deliberately excluded because they are not markets.
 */
export const DERIV_URL = "wss://api.derivws.com/trading/v1/options/ws/public";
export type DerivKind = "forex" | "metal" | "index";
export interface DerivInstrument { ticker: string; name: string; kind: DerivKind; currency: string; decimals: number }

const index = (ticker: string, name: string, currency: string): DerivInstrument => ({ ticker, name, kind: "index", currency, decimals: 2 });
const fx = (pair: string, decimals: number): DerivInstrument => ({ ticker: `frx${pair}`, name: `${pair.slice(0, 3)}/${pair.slice(3)}`, kind: "forex", currency: pair.slice(3), decimals });
const metal = (pair: string, name: string, decimals: number): DerivInstrument => ({ ticker: `frx${pair}`, name, kind: "metal", currency: "USD", decimals });
/** Catalog from Deriv's `active_symbols` (forex, commodities and indices markets), 2026-11-30. */
export const DERIV_INSTRUMENTS: readonly DerivInstrument[] = [
  ...["EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURAUD", "EURCAD", "EURCHF", "EURNZD", "GBPAUD", "GBPCAD", "GBPCHF", "GBPNZD", "AUDCAD", "AUDCHF", "AUDNZD"].map(pair => fx(pair, 5)),
  ...["USDJPY", "EURJPY", "GBPJPY", "AUDJPY", "NZDJPY"].map(pair => fx(pair, 3)),
  fx("USDMXN", 4), fx("USDPLN", 4),
  metal("XAUUSD", "Gold/USD", 2), metal("XAGUSD", "Silver/USD", 4), metal("XPTUSD", "Platinum/USD", 2), metal("XPDUSD", "Palladium/USD", 2),
  index("OTC_SPC", "US 500", "USD"), index("OTC_NDX", "US Tech 100", "USD"), index("OTC_DJI", "Wall Street 30", "USD"),
  index("OTC_GDAXI", "Germany 40", "EUR"), index("OTC_FTSE", "UK 100", "GBP"), index("OTC_FCHI", "France 40", "EUR"),
  index("OTC_SX5E", "Euro 50", "EUR"), index("OTC_AEX", "Netherlands 25", "EUR"), index("OTC_SSMI", "Swiss 20", "CHF"),
  index("OTC_N225", "Japan 225", "JPY"), index("OTC_HSI", "Hong Kong 50", "HKD"), index("OTC_AS51", "Australia 200", "AUD"),
];
const BY_TICKER = new Map(DERIV_INSTRUMENTS.map(item => [item.ticker, item]));
export function derivInstrument(ticker: string): DerivInstrument | undefined { return BY_TICKER.get(ticker); }

/** Candle granularities Deriv accepts, in seconds. */
export const DERIV_GRANULARITIES = [60, 120, 180, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 86400] as const;
/** Deriv keeps about one year of candles. */
export const DERIV_LOOKBACK_S = 366 * 86_400;
/** Largest window one `ticks_history` request reliably answers in full. */
export const DERIV_WINDOW_CANDLES = 1000;

/** Native granularity for a chart interval; coarser or uneven intervals aggregate the largest dividing granularity. */
export function derivPlan(timeframe: string): { granularity: number; resample: boolean } | null {
  const interval = parseInterval(timeframe);
  if (!interval || interval.unit === "T" || interval.ms < 60_000) return null;
  if (["W", "M"].includes(interval.unit) || interval.ms > 86_400_000) return { granularity: 86_400, resample: true };
  const seconds = interval.ms / 1000;
  const native = DERIV_GRANULARITIES.findLast(granularity => seconds % granularity === 0);
  return native ? { granularity: native, resample: native !== seconds } : null;
}

const price = (value: unknown) => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) && number > 0 ? number : null;
};
/** History candles (`epoch`, numbers) and stream updates (`open_time`, strings) → OHLCV without volume. */
export function parseDerivCandle(raw: unknown): OHLCV | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const time = typeof value.open_time === "number" ? value.open_time : value.epoch;
  const [open, high, low, close] = [value.open, value.high, value.low, value.close].map(price);
  if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0 || open === null || high === null || low === null || close === null) return null;
  if (high < Math.max(open, close) || low > Math.min(open, close)) return null;
  return { time: time * 1000, open, high, low, close, volume: 0 };
}

/** Builds the chart series from native candles. */
export function derivSeries(native: readonly OHLCV[], timeframe: string, plan: { resample: boolean }): OHLCV[] {
  const sorted = [...native].sort((a, b) => a.time - b.time);
  return plan.resample ? aggregateBars(sorted, timeframe) : sorted;
}

export type DerivStatus = "connecting" | "live" | "reconnecting";
type Message = Record<string, unknown>;
interface Pending { resolve(value: Message): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
interface Subscription { request: Message; listener(message: Message): void; id?: string }
/**
 * One shared Deriv socket: request/response by `req_id`, streaming subscriptions that are restored after reconnects,
 * keep-alive pings and bounded exponential retry.
 */
export class DerivClient {
  private socket: WebSocket | null = null;
  private opening: Promise<WebSocket> | null = null;
  private seq = 0; private attempts = 0; private closed = false;
  private pending = new Map<number, Pending>();
  private subscriptions = new Map<number, Subscription>();
  private ping: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  constructor(private hooks: { status?(value: DerivStatus, message: string): void; reconnected?(): void } = {},
    private factory: (url: string) => WebSocket = url => new WebSocket(url)) {}
  private open(): Promise<WebSocket> {
    if (this.closed) return Promise.reject(new Error("The Deriv connection was closed."));
    if (this.socket?.readyState === 1) return Promise.resolve(this.socket);
    if (this.opening) return this.opening;
    const reconnect = this.attempts > 0;
    this.hooks.status?.(reconnect ? "reconnecting" : "connecting", "");
    this.opening = new Promise<WebSocket>((resolve, reject) => {
      let socket: WebSocket;
      try { socket = this.factory(DERIV_URL); } catch { this.opening = null; this.schedule(); reject(new Error("Deriv is not reachable.")); return; }
      const deadline = setTimeout(() => socket.close(), 12_000);
      socket.onopen = () => {
        clearTimeout(deadline); this.socket = socket; this.opening = null; this.attempts = 0;
        this.ping = setInterval(() => { if (socket.readyState === 1) socket.send(JSON.stringify({ ping: 1 })); }, 30_000);
        this.hooks.status?.("live", "");
        for (const [id, subscription] of this.subscriptions) this.send(socket, { ...subscription.request, req_id: id });
        if (reconnect) this.hooks.reconnected?.();
        resolve(socket);
      };
      socket.onmessage = event => this.receive(event.data);
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        clearTimeout(deadline);
        if (this.socket === socket) this.socket = null;
        const wasOpening = this.opening !== null; this.opening = null;
        if (this.ping) clearInterval(this.ping); this.ping = null;
        for (const [id, request] of this.pending) { clearTimeout(request.timer); request.reject(new Error("The Deriv connection closed.")); this.pending.delete(id); }
        for (const subscription of this.subscriptions.values()) subscription.id = undefined;
        if (wasOpening) reject(new Error("Deriv is not reachable."));
        this.schedule();
      };
    });
    return this.opening;
  }
  private schedule() {
    if (this.closed || this.retry || !this.subscriptions.size) return;
    this.hooks.status?.("reconnecting", "The Deriv connection was interrupted. Reconnecting.");
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.attempts++, 5));
    this.retry = setTimeout(() => { this.retry = null; this.open().catch(() => {}); }, delay);
  }
  private send(socket: WebSocket, payload: Message) { socket.send(JSON.stringify(payload)); }
  private receive(data: unknown) {
    let message: Message;
    try { message = JSON.parse(String(data)) as Message; } catch { return; }
    if (!message || typeof message !== "object") return;
    const id = typeof message.req_id === "number" ? message.req_id : -1;
    const subscription = this.subscriptions.get(id);
    if (subscription) {
      const handle = (message.subscription as { id?: unknown } | undefined)?.id;
      if (typeof handle === "string") subscription.id = handle;
      subscription.listener(message);
      return;
    }
    const request = this.pending.get(id);
    if (!request) return;
    clearTimeout(request.timer); this.pending.delete(id);
    const error = message.error as { message?: unknown } | undefined;
    if (error) request.reject(new Error(`Deriv: ${typeof error.message === "string" ? error.message : "request failed"}`));
    else request.resolve(message);
  }
  async request(payload: Message, timeout = 20_000): Promise<Message> {
    const socket = await this.open();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Deriv did not answer in time.")); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.send(socket, { ...payload, req_id: id });
    });
  }
  /** Streams every message of a `subscribe: 1` request, including the first answer, until the returned stop is called. */
  subscribe(payload: Message, listener: (message: Message) => void): () => void {
    const id = ++this.seq, request = { ...payload, subscribe: 1 };
    this.subscriptions.set(id, { request, listener });
    if (this.socket?.readyState === 1) this.send(this.socket, { ...request, req_id: id });
    else this.open().catch(() => {});
    return () => {
      const subscription = this.subscriptions.get(id);
      this.subscriptions.delete(id);
      if (subscription?.id && this.socket?.readyState === 1) this.send(this.socket, { forget: subscription.id });
    };
  }
  close() {
    this.closed = true; this.subscriptions.clear();
    if (this.retry) clearTimeout(this.retry); this.retry = null;
    if (this.ping) clearInterval(this.ping); this.ping = null;
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error("The Deriv connection was closed.")); }
    this.pending.clear();
    if (this.socket) { this.socket.onopen = this.socket.onmessage = this.socket.onerror = this.socket.onclose = null; this.socket.close(); this.socket = null; }
    this.opening = null;
  }
}

/**
 * Loads native candles backwards in windows of at most {@link DERIV_WINDOW_CANDLES}, up to four requests at once. It
 * stops at the requested count, the one-year retention, or four days without candles (weekends span two days).
 */
export async function loadDerivCandles(client: Pick<DerivClient, "request">, ticker: string, granularity: number, wanted: number, endMs = Date.now(), nowMs = Date.now()): Promise<OHLCV[]> {
  const rows = new Map<number, OHLCV>();
  const window = DERIV_WINDOW_CANDLES * granularity, floor = Math.floor(nowMs / 1000) - DERIV_LOOKBACK_S;
  let cursor = Math.floor(endMs / 1000), empty = 0;
  while (rows.size < wanted && cursor > floor && empty < 4 * 86_400) {
    const count = Math.max(1, Math.min(4, Math.ceil((wanted - rows.size) / DERIV_WINDOW_CANDLES)));
    const windows = Array.from({ length: count }, (_, k) => [Math.max(floor, cursor - (k + 1) * window + 1), cursor - k * window] as const).filter(([start, end]) => end > start);
    const before = rows.size;
    const parts = await Promise.all(windows.map(([start, end]) => client.request({ ticks_history: ticker, style: "candles", granularity, start, end, count: DERIV_WINDOW_CANDLES })));
    for (const part of parts) for (const raw of Array.isArray(part.candles) ? part.candles : []) {
      const bar = parseDerivCandle(raw);
      if (bar && bar.time <= endMs) rows.set(bar.time, bar);
    }
    empty = rows.size === before ? empty + windows.length * window : 0;
    cursor -= windows.length * window;
  }
  return [...rows.values()].sort((a, b) => a.time - b.time).slice(-wanted);
}

/** Chart bars for a timeframe: native history aggregated where needed, trimmed to `count`. */
export async function loadDerivBars(client: Pick<DerivClient, "request">, ticker: string, timeframe: string, count: number, end?: number) {
  const plan = derivPlan(timeframe);
  if (!plan) throw new Error("Deriv charts support one-minute and longer intervals.");
  const interval = parseInterval(timeframe)!;
  const factor = plan.resample ? Math.ceil(interval.ms / (plan.granularity * 1000)) : 1;
  const native = await loadDerivCandles(client, ticker, plan.granularity, Math.min(20_000, (count + 1) * factor), end);
  let bars = derivSeries(native, timeframe, plan);
  // A window that starts mid-bucket would make the oldest aggregate look complete.
  if (plan.resample && native.length && bucketStart(timeframe, native[0].time) < native[0].time) bars = bars.slice(1);
  return { plan, native, bars: bars.slice(-count) };
}

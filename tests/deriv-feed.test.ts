import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DERIV_INSTRUMENTS, DERIV_URL, DerivClient, derivInstrument, derivPlan, loadDerivBars, loadDerivCandles, parseDerivCandle } from "@/lib/market/deriv";
import { derivSymbol, displayTicker, isSymbolId, providerOf, tickerOf } from "@/lib/symbolId";
import { describeSymbol, getSymbol } from "@/lib/symbols";
import { resolveAssetIconKey } from "@/lib/assetIcon";
import { readSearchPreferences, validSearchPreferences } from "@/lib/market/symbolSearch";
import { validateRule } from "@/lib/server/alertService";
import { MarketService } from "@/lib/market/service";
import { useChartStore } from "@/stores/useChartStore";
import type { OHLCV } from "@/types/trading";

const MIN = 60_000;
const start = Date.parse("2026-11-30T10:00:00Z");
const candle = (time: number, close = 1.1, extra: Partial<OHLCV> = {}) => ({ epoch: time / 1000, open: 1.1, high: Math.max(1.12, close), low: Math.min(1.08, close), close, ...extra });
const bar = (time: number, close = 1.1): OHLCV => ({ time, open: 1.1, high: Math.max(1.12, close), low: Math.min(1.08, close), close, volume: 0 });

class Socket {
  static all: Socket[] = [];
  readyState = 0; sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null; onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null; onerror: (() => void) | null = null;
  constructor(public url: string) { Socket.all.push(this); }
  send(value: string) { this.sent.push(JSON.parse(value)); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.onclose?.(); }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
  last(match: (message: Record<string, unknown>) => boolean) { return [...this.sent].reverse().find(match)!; }
}
const factory = (url: string) => new Socket(url) as unknown as WebSocket;

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(start); Socket.all = []; });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Deriv symbols and planning", () => {
  it("identifies forex, metal and OTC index symbols and rejects synthetic indices", () => {
    expect(providerOf("DRV:frxEURUSD")).toBe("deriv"); expect(tickerOf("DRV:OTC_SPC")).toBe("OTC_SPC");
    expect(derivSymbol(" frxXAUUSD ")).toBe("DRV:frxXAUUSD");
    for (const symbol of ["DRV:frxEURUSD", "DRV:frxXAUUSD", "DRV:OTC_GDAXI"]) expect(isSymbolId(symbol)).toBe(true);
    for (const symbol of ["DRV:R_100", "DRV:BOOM1000", "DRV:1HZ100V", "DRV:frxeurusd", "DRV:../x", "DRV:"]) expect(isSymbolId(symbol)).toBe(false);
    expect(displayTicker("DRV:frxEURUSD")).toBe("EURUSD"); expect(displayTicker("DRV:OTC_SPC")).toBe("SPC");
    expect(DERIV_INSTRUMENTS).toHaveLength(41);
    expect(DERIV_INSTRUMENTS.every(item => isSymbolId(derivSymbol(item.ticker)))).toBe(true);
    expect(new Set(DERIV_INSTRUMENTS.map(item => item.ticker)).size).toBe(41);
    expect(derivInstrument("OTC_GDAXI")).toMatchObject({ name: "Germany 40", currency: "EUR", kind: "index" });
    expect(derivInstrument("frxUSDJPY")).toMatchObject({ currency: "JPY", decimals: 3 });
  });
  it("describes Deriv markets as OTC prices without inventing crypto or Binance metadata", () => {
    expect(describeSymbol("DRV:frxXAUUSD")).toMatchObject({ title: "Gold/USD", venue: "Deriv", quote: "USD", caption: "METAL · DERIV · OTC", crypto: false, feed: "Deriv" });
    expect(describeSymbol("DRV:OTC_SPC").caption).toBe("INDEX · DERIV · OTC");
    expect(getSymbol("DRV:frxEURUSD").name).toBe("EUR/USD");
    expect(resolveAssetIconKey("DRV:frxXAUUSD")).toMatchObject({ key: "commodity:GOLD", monogram: "AU" });
    expect(resolveAssetIconKey("DRV:OTC_GDAXI")).toMatchObject({ category: "index", code: "DAX" });
    expect(resolveAssetIconKey("DRV:frxEURUSD")).toMatchObject({ key: "forex:EURUSD" });
  });
  it("uses native granularities where Deriv has them and aggregates the largest divisor otherwise", () => {
    expect(derivPlan("1m")).toEqual({ granularity: 60, resample: false });
    expect(derivPlan("4h")).toEqual({ granularity: 14_400, resample: false });
    expect(derivPlan("45m")).toEqual({ granularity: 900, resample: true });
    expect(derivPlan("3h")).toEqual({ granularity: 3_600, resample: true });
    expect(derivPlan("1D")).toEqual({ granularity: 86_400, resample: false });
    expect(derivPlan("1W")).toEqual({ granularity: 86_400, resample: true });
    expect(derivPlan("1M")).toEqual({ granularity: 86_400, resample: true });
    for (const timeframe of ["30s", "1s", "100T", "nonsense"]) expect(derivPlan(timeframe)).toBeNull();
  });
  it("parses history and stream candles and rejects inconsistent prices", () => {
    expect(parseDerivCandle({ epoch: 1796042280, open: 1.0902, high: 1.0902, low: 1.09016, close: 1.09018 })).toEqual({ time: 1796042280000, open: 1.0902, high: 1.0902, low: 1.09016, close: 1.09018, volume: 0 });
    expect(parseDerivCandle({ open_time: 1796042280, epoch: 1796042301, open: "1.09020", high: "1.09020", low: "1.09016", close: "1.09018" })).toMatchObject({ time: 1796042280000, close: 1.09018 });
    for (const raw of [null, {}, { epoch: 1, open: 2, high: 1, low: 1, close: 1 }, { epoch: 1, open: 1, high: 1, low: 1, close: 0 }, { epoch: 1.5, open: 1, high: 1, low: 1, close: 1 }, { epoch: 1, open: "x", high: 1, low: 1, close: 1 }])
      expect(parseDerivCandle(raw)).toBeNull();
  });
});

describe("Deriv history loading", () => {
  const client = (rows: (start: number, end: number, granularity: number) => unknown[]) => {
    const request = vi.fn(async (payload: Record<string, unknown>) => ({ candles: rows(payload.start as number, payload.end as number, payload.granularity as number) }));
    return { request };
  };
  it("loads backwards in 1,000-candle windows, at most four at a time, until the requested count", async () => {
    const every = (from: number, to: number, g: number) => Array.from({ length: Math.floor((to - from) / g) + 1 }, (_, i) => candle((from + i * g) * 1000)).filter(row => row.epoch <= to);
    const fake = client(every);
    const bars = await loadDerivCandles(fake, "frxEURUSD", 60, 2500, start, start);
    expect(bars).toHaveLength(2500);
    expect(bars.at(-1)!.time).toBeLessThanOrEqual(start);
    expect(fake.request).toHaveBeenCalledTimes(3);
    for (const [payload] of fake.request.mock.calls) {
      expect(payload).toMatchObject({ ticks_history: "frxEURUSD", style: "candles", granularity: 60, count: 1000 });
      expect((payload.end as number) - (payload.start as number)).toBeLessThan(1000 * 60);
    }
  });
  it("stops after four days without candles and never reaches past one year", async () => {
    const empty = client(() => []);
    expect(await loadDerivCandles(empty, "frxEURUSD", 60, 5000, start, start)).toEqual([]);
    // 4 days / 1,000 minutes per window → six empty windows (two rounds of four requests).
    expect(empty.request.mock.calls.length).toBeLessThanOrEqual(8);
    const daily = client((from, to) => [candle(to * 1000)]);
    await loadDerivCandles(daily, "frxXAUUSD", 86_400, 5000, start, start);
    const floor = start / 1000 - 366 * 86_400;
    for (const [payload] of daily.request.mock.calls) expect(payload.start as number).toBeGreaterThanOrEqual(floor);
  });
  it("aggregates uneven intervals and drops a partial oldest bucket", async () => {
    const quarter = 15 * MIN;
    const rows = Array.from({ length: 10 }, (_, i) => candle(start - (9 - i) * quarter, 1.1 + i / 100));
    const fake = { request: vi.fn(async (payload: Record<string, unknown>) => ({ candles: payload.end as number >= start / 1000 - quarter / 1000 ? rows : [] })) };
    const { plan, bars } = await loadDerivBars(fake, "frxEURUSD", "45m", 3, start);
    expect(plan).toEqual({ granularity: 900, resample: true });
    expect(bars.length).toBeLessThanOrEqual(3);
    for (const value of bars) expect(value.time % (45 * MIN)).toBe(0);
    expect(bars.at(-1)!.close).toBeCloseTo(1.19);
    await expect(loadDerivBars(fake, "frxEURUSD", "30s", 3)).rejects.toThrow(/one-minute/);
  });
});

describe("DerivClient", () => {
  it("matches answers by req_id, reports Deriv errors and times out silent requests", async () => {
    const statuses: string[] = [];
    const client = new DerivClient({ status: value => statuses.push(value) }, factory);
    const answer = client.request({ ticks_history: "frxEURUSD" });
    const socket = Socket.all[0];
    expect(socket.url).toBe(DERIV_URL);
    socket.open(); await Promise.resolve();
    const sent = socket.last(message => message.ticks_history === "frxEURUSD");
    socket.receive({ req_id: 999, candles: [] });
    socket.receive({ req_id: sent.req_id, candles: [candle(start)] });
    expect(await answer).toMatchObject({ candles: [candle(start)] });
    const failing = client.request({ ticks_history: "frxBAD" });
    await Promise.resolve();
    socket.receive({ req_id: socket.last(message => message.ticks_history === "frxBAD").req_id, error: { message: "Invalid symbol" } });
    await expect(failing).rejects.toThrow("Deriv: Invalid symbol");
    const silent = client.request({ time: 1 }, 1000);
    const assertion = expect(silent).rejects.toThrow(/did not answer/);
    await vi.advanceTimersByTimeAsync(1000);
    await assertion;
    expect(statuses).toEqual(["connecting", "live"]);
    client.close();
  });
  it("streams subscriptions, restores them after a reconnect and forgets them on stop", async () => {
    const reconnected = vi.fn(), statuses: string[] = [];
    const client = new DerivClient({ reconnected, status: value => statuses.push(value) }, factory);
    const listener = vi.fn();
    const stop = client.subscribe({ ticks_history: "frxEURUSD", style: "candles", granularity: 60, count: 1, end: "latest" }, listener);
    const first = Socket.all[0];
    first.open();
    const request = first.last(message => message.subscribe === 1);
    expect(request).toMatchObject({ ticks_history: "frxEURUSD", subscribe: 1 });
    first.receive({ req_id: request.req_id, candles: [candle(start)], subscription: { id: "sub-1" } });
    first.receive({ req_id: request.req_id, ohlc: { open_time: start / 1000, open: "1.1", high: "1.12", low: "1.08", close: "1.11" }, subscription: { id: "sub-1" } });
    expect(listener).toHaveBeenCalledTimes(2);
    first.close();
    expect(statuses.at(-1)).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1000);
    const second = Socket.all[1];
    second.open();
    expect(second.last(message => message.subscribe === 1)).toMatchObject({ ticks_history: "frxEURUSD", req_id: request.req_id });
    expect(reconnected).toHaveBeenCalledTimes(1);
    second.receive({ req_id: request.req_id, candles: [], subscription: { id: "sub-2" } });
    expect(listener).toHaveBeenCalledTimes(3);
    stop();
    expect(second.sent.at(-1)).toEqual({ forget: "sub-2" });
    expect(second.sent.filter(message => message.ping)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(second.sent.filter(message => message.ping)).toHaveLength(1);
    client.close();
    second.receive({ req_id: request.req_id, candles: [candle(start)] });
    expect(listener).toHaveBeenCalledTimes(3);
  });
});

describe("Deriv in the market service", () => {
  let service: MarketService | null = null;
  afterEach(() => { service?.stop(); service = null; });
  it("publishes watchlist quotes from the daily subscription and live chart bars with close events", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The newest minute is still forming while history loads.
    vi.setSystemTime(start - 30_000);
    vi.stubGlobal("WebSocket", Socket);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({}, { status: 404 })));
    useChartStore.getState().set({ symbol: "DRV:frxEURUSD", timeframe: "1m", quotes: {}, candles: [], trades: [] });
    service = new MarketService();
    service.start(["DRV:frxEURUSD"], "auto");
    const socket = Socket.all.find(value => value.url === DERIV_URL)!;
    socket.open();
    const daily = socket.last(message => message.granularity === 86_400);
    expect(daily).toMatchObject({ ticks_history: "frxEURUSD", count: 2, subscribe: 1 });
    socket.receive({ req_id: daily.req_id, candles: [candle(start - 86_400_000, 1.08), candle(start - 36_000_000, 1.1)], subscription: { id: "day" } });
    expect(useChartStore.getState().quotes["DRV:frxEURUSD"]).toMatchObject({ price: 1.1, change: expect.closeTo(0.02, 10) });
    expect(useChartStore.getState().quotes["DRV:frxEURUSD"].metrics?.range.period).toBe("session");

    const loading = service.history("DRV:frxEURUSD", "1m", 3);
    // The newest window holds the candles; older windows are empty until the loader stops after four quiet days.
    const answered = new Set<unknown>();
    for (let round = 0; round < 12; round++) {
      await vi.advanceTimersByTimeAsync(0);
      for (const message of socket.sent.filter(value => value.granularity === 60 && value.start !== undefined && !answered.has(value.req_id))) {
        answered.add(message.req_id);
        socket.receive({ req_id: message.req_id, candles: (message.end as number) >= start / 1000 - 60 ? [candle(start - 3 * MIN), candle(start - 2 * MIN), candle(start - MIN)] : [] });
      }
    }
    expect(await loading).toEqual([bar(start - 3 * MIN), bar(start - 2 * MIN), bar(start - MIN)]);
    const live = socket.last(message => message.granularity === 60 && message.subscribe === 1);
    expect(live).toMatchObject({ ticks_history: "frxEURUSD", count: 1, end: "latest" });

    const updated = vi.fn(), closed = vi.fn();
    service.subscribe("DRV:frxEURUSD", "1m", updated);
    service.onClose(closed);
    socket.receive({ req_id: live.req_id, ohlc: { open_time: (start - MIN) / 1000, open: "1.1", high: "1.13", low: "1.08", close: "1.105" }, subscription: { id: "live" } });
    expect(updated).toHaveBeenLastCalledWith(expect.objectContaining({ time: start - MIN, high: 1.13, close: 1.105 }));
    expect(closed).not.toHaveBeenCalled();
    socket.receive({ req_id: live.req_id, ohlc: { open_time: start / 1000, open: "1.105", high: "1.106", low: "1.104", close: "1.106" }, subscription: { id: "live" } });
    expect(updated).toHaveBeenLastCalledWith(expect.objectContaining({ time: start, close: 1.106 }));
    expect(closed).toHaveBeenCalledWith("DRV:frxEURUSD", "1m", expect.objectContaining({ time: start - MIN, close: 1.105 }), false);
    expect(useChartStore.getState().candles.at(-1)).toMatchObject({ time: start, close: 1.106 });
    expect(service.barsFor("DRV:frxEURUSD", "1m").map(value => value.time)).toEqual([start - 3 * MIN, start - 2 * MIN, start - MIN, start]);
  });
});

describe("Deriv integration guards", () => {
  it("enables Deriv in older search preferences and backups, but keeps an explicit opt-out", () => {
    const old = { enabledExchanges: ["binance", "yahoo"], exchangePriority: ["binance", "hyperliquid", "bybit", "kraken", "yahoo", "alpaca"] };
    expect(validSearchPreferences(old)).toBe(true);
    expect(readSearchPreferences(old)).toEqual({ enabledExchanges: ["binance", "yahoo", "deriv"], exchangePriority: [...old.exchangePriority, "deriv"] });
    const optedOut = { enabledExchanges: ["binance"], exchangePriority: [...old.exchangePriority, "deriv"] };
    expect(readSearchPreferences(optedOut).enabledExchanges).toEqual(["binance"]);
    expect(validSearchPreferences({ enabledExchanges: [], exchangePriority: ["binance", "hyperliquid", "bybit", "kraken", "yahoo"] })).toBe(false);
    expect(validSearchPreferences({ enabledExchanges: [], exchangePriority: ["binance", "binance", "bybit", "kraken", "yahoo", "alpaca"] })).toBe(false);
  });
  it("keeps Deriv symbols out of server-side alerts", () => {
    const leaf = { op: "leaf", leaf: { type: "compare", left: { type: "quote", field: "price" }, comparator: ">", right: { type: "number", value: 2000 } } };
    const rule = { id: "fixture-rule", name: "Gold", kind: "technical", status: "active", scope: { type: "symbol", symbol: "DRV:frxXAUUSD", timeframe: "1m" }, condition: leaf, frequency: "tick", repeat: true, cooldownMs: 0, sound: false, browserNotification: false, serverSide: true, createdAt: 1 };
    expect(() => validateRule(rule)).toThrow(/Deriv markets stream to the browser only/);
    expect(() => validateRule({ ...rule, scope: { ...rule.scope, symbol: "BTCUSDT" }, condition: { ...leaf, leaf: { ...leaf.leaf, symbol: "DRV:OTC_SPC" } } })).toThrow(/Deriv markets/);
  });
});

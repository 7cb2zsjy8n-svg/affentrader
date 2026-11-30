import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alpacaBarsRequest, alpacaSnapshotsRequest, resolveAlpacaCredentials, serverAlpacaCredentials } from "@/lib/server/alpaca";
import { optionsFlowRequest } from "@/lib/server/optionsFlow";
import { GET, POST } from "@/app/api/alpaca/route";
import { IEX_POLL_HIDDEN_MS, IEX_POLL_MS, IexPoller, type IexStreamHost } from "@/lib/market/alpacaClient";
import { alpacaRequestAuth, probeAlpacaServer, resetAlpacaServerProbe, useAlpacaStore } from "@/stores/useAlpacaStore";
import { MarketService } from "@/lib/market/service";
import { useChartStore } from "@/stores/useChartStore";
import type { IexSnapshot } from "@/lib/market/alpaca";
import type { OHLCV } from "@/types/trading";

const server = { key: "SERVER_FIXTURE_KEY", secret: "SERVER_FIXTURE_SECRET" };
const session = { key: "SESSION_FIXTURE_KEY", secret: "SESSION_FIXTURE_SECRET" };
const minute = Date.parse("2026-10-30T14:30:00Z");
const ohlcv = (offset: number, close = 100 + offset): OHLCV => ({ time: minute + offset * 60_000, open: 100, high: 110, low: 90, close, volume: 2 });
const rawBar = (offset: number, close = 100 + offset) => ({ t: new Date(minute + offset * 60_000).toISOString(), o: 100, h: 110, l: 90, c: close, v: 2, n: 1, vw: 100 });
const upstreamSnapshot = (offset = 0, patch: Record<string, unknown> = {}) => ({
  latestTrade: { t: new Date(minute + offset * 60_000 + 30_000).toISOString(), x: "V", p: 105.5, s: 3, c: ["@"], i: 1000 + offset, z: "C" },
  latestQuote: { ap: 106, bp: 105, as: 1, bs: 1, t: new Date(minute).toISOString() },
  minuteBar: rawBar(offset), dailyBar: { ...rawBar(0), t: "2026-10-30T04:00:00Z", h: 112, l: 88 }, prevDailyBar: { ...rawBar(0), t: "2026-10-29T04:00:00Z", c: 100 },
  ...patch,
});
const snapshot = (offset = 0, close = 100 + offset): IexSnapshot => ({
  trade: { price: 105.5, quantity: 3, time: minute + offset * 60_000 + 30_000, id: String(1000 + offset) },
  minute: ohlcv(offset, close), daily: { time: Date.parse("2026-10-30T04:00:00Z"), open: 100, high: 112, low: 88, close: 100, volume: 2 }, previousClose: 100,
});
const host = () => ({ credentials: vi.fn(() => { throw new Error("server mode must not ask for session keys"); }), trade: vi.fn(), bar: vi.fn(), status: vi.fn(), subscription: vi.fn(), gap: vi.fn() }) satisfies IexStreamHost;
const reply = (body: unknown, status = 200) => Response.json(body, { status });

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(minute + 90_000);
  useAlpacaStore.getState().disconnect(); resetAlpacaServerProbe(); useAlpacaStore.setState({ server: null });
});
afterEach(() => { useAlpacaStore.getState().disconnect(); resetAlpacaServerProbe(); vi.useRealTimers(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Alpaca deployment credentials", () => {
  it("reads ALPACA_* first, accepts the SDK's APCA_* names and ignores incomplete or malformed values", () => {
    expect(serverAlpacaCredentials({ ALPACA_API_KEY_ID: server.key, ALPACA_API_SECRET_KEY: server.secret, APCA_API_KEY_ID: "OTHER_KEY_1", APCA_API_SECRET_KEY: "OTHER_SECRET" })).toEqual(server);
    expect(serverAlpacaCredentials({ APCA_API_KEY_ID: ` ${server.key} `, APCA_API_SECRET_KEY: server.secret })).toEqual(server);
    expect(serverAlpacaCredentials({ ALPACA_API_KEY_ID: server.key })).toBeNull();
    expect(serverAlpacaCredentials({ ALPACA_API_KEY_ID: "short", ALPACA_API_SECRET_KEY: server.secret })).toBeNull();
    expect(serverAlpacaCredentials({})).toBeNull();
  });
  it("prefers supplied session keys and never replaces malformed supplied keys with the server's", () => {
    expect(resolveAlpacaCredentials(session, server)).toEqual(session);
    expect(resolveAlpacaCredentials(undefined, server)).toEqual(server);
    expect(resolveAlpacaCredentials(null, server)).toEqual(server);
    expect(resolveAlpacaCredentials({ key: "bad", secret: "bad" }, server)).toBeNull();
    expect(resolveAlpacaCredentials(undefined, null)).toBeNull();
  });
  it("loads history with server keys as headers only when the request carries none", async () => {
    const fetcher = vi.fn(async () => reply({ bars: { AAPL: [rawBar(0)] }, next_page_token: null }));
    const result = await alpacaBarsRequest({ ticker: "AAPL", timeframe: "1Min", end: minute, limit: 10 }, fetcher, server);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).not.toContain("FIXTURE");
    expect(init.headers).toEqual({ "APCA-API-KEY-ID": server.key, "APCA-API-SECRET-KEY": server.secret });
    expect(result.bars).toEqual([ohlcv(0)]);
    await expect(alpacaBarsRequest({ ticker: "AAPL", timeframe: "1Min", end: minute, limit: 10 }, fetcher, null)).rejects.toMatchObject({ status: 400 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("requests fixed IEX snapshots and returns only validated trade, minute and daily fields", async () => {
    const fetcher = vi.fn(async () => reply({ AAPL: upstreamSnapshot(), MSFT: upstreamSnapshot(0, { minuteBar: { ...rawBar(0), l: 200 }, latestTrade: { p: -1 } }), "BRK.B": null }));
    const result = await alpacaSnapshotsRequest({ tickers: ["AAPL", "MSFT", "BRK.B", "AAPL"] }, fetcher, server);
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const params = new URL(url).searchParams;
    expect(url.startsWith("https://data.alpaca.markets/v2/stocks/snapshots?")).toBe(true);
    expect(params.get("feed")).toBe("iex"); expect(params.get("symbols")).toBe("AAPL,MSFT,BRK.B");
    expect(init).toMatchObject({ cache: "no-store", redirect: "error", headers: { "APCA-API-KEY-ID": server.key } });
    expect(result.snapshots.AAPL).toEqual(snapshot());
    expect(result.snapshots.MSFT).toMatchObject({ trade: null, minute: null, previousClose: 100 });
    expect(result.snapshots).not.toHaveProperty("BRK.B");
    expect(JSON.stringify(result)).not.toMatch(/latestQuote|FIXTURE/);
  });
  it("rejects invalid snapshot requests before contacting Alpaca and sanitizes upstream failures", async () => {
    const fetcher = vi.fn(async () => new Response("SERVER_FIXTURE_SECRET leaked", { status: 403 }));
    for (const input of [{ tickers: [] }, { tickers: ["../x"] }, { tickers: Array.from({ length: 101 }, (_, i) => `T${i}`) }, { tickers: ["AAPL"], credentials: { key: "bad" } }, null])
      await expect(alpacaSnapshotsRequest(input, fetcher, server)).rejects.toMatchObject({ status: 400 });
    await expect(alpacaSnapshotsRequest({ tickers: ["AAPL"] }, fetcher, null)).rejects.toMatchObject({ status: 400 });
    expect(fetcher).not.toHaveBeenCalled();
    const failure = await alpacaSnapshotsRequest({ tickers: ["AAPL"] }, fetcher, server).then(() => null, (error: Error & { status: number }) => error);
    if (!failure) throw new Error("expected the snapshot request to fail");
    expect(failure.status).toBe(403); expect(failure.message).not.toContain("FIXTURE");
    await expect(alpacaSnapshotsRequest({ tickers: ["AAPL"] }, vi.fn(async () => reply([])), server)).rejects.toMatchObject({ status: 502 });
    await expect(alpacaSnapshotsRequest({ tickers: ["AAPL"] }, vi.fn(async () => { throw new Error("offline"); }), server)).rejects.toMatchObject({ status: 503 });
  });
  it("reports whether deployment keys exist without revealing them and serves snapshots through the route", async () => {
    const same = (init: RequestInit = {}) => new Request("http://localhost/api/alpaca", { ...init, headers: { origin: "http://localhost", "content-type": "application/json", ...init.headers } });
    let response = await GET(same());
    expect(await response.json()).toEqual({ server: false });
    expect(response.headers.get("cache-control")).toBe("no-store, private");
    vi.stubEnv("ALPACA_API_KEY_ID", server.key); vi.stubEnv("ALPACA_API_SECRET_KEY", server.secret);
    response = await GET(same());
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ server: true }); expect(text).not.toContain("FIXTURE");
    expect((await GET(new Request("http://localhost/api/alpaca", { headers: { origin: "https://evil.example" } }))).status).toBe(403);
    const upstream = vi.fn(async () => reply({ AAPL: upstreamSnapshot() }));
    vi.stubGlobal("fetch", upstream);
    response = await POST(same({ method: "POST", body: JSON.stringify({ action: "snapshots", tickers: ["AAPL"] }) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ snapshots: { AAPL: snapshot() } });
    expect((upstream.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ "APCA-API-SECRET-KEY": server.secret });
  });
  it("lets options flow fall back to server keys", async () => {
    const fetcher = vi.fn(async () => reply({ snapshots: {} }));
    await optionsFlowRequest({ tickers: ["AAPL"] }, new AbortController().signal, fetcher, minute, server);
    expect((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ "APCA-API-KEY-ID": server.key });
    await expect(optionsFlowRequest({ tickers: ["AAPL"] }, new AbortController().signal, fetcher, minute, null)).rejects.toMatchObject({ status: 400 });
  });
});

describe("server-key connection in the browser", () => {
  it("auto-connects once when the deployment has keys and respects an explicit disconnect until reload", async () => {
    const fetcher = vi.fn(async () => reply({ server: true }));
    await probeAlpacaServer(fetcher);
    expect(useAlpacaStore.getState()).toMatchObject({ server: true, enabled: true, source: "server", status: "connecting" });
    expect(alpacaRequestAuth()).toEqual({});
    expect(JSON.stringify(useAlpacaStore.getState())).not.toContain("FIXTURE");
    useAlpacaStore.getState().disconnect();
    await probeAlpacaServer(fetcher);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(useAlpacaStore.getState().enabled).toBe(false);
    expect(() => alpacaRequestAuth()).toThrow(/Connect Alpaca/);
    useAlpacaStore.getState().connectServer();
    expect(useAlpacaStore.getState().source).toBe("server");
  });
  it("keeps session keys when they were entered first and stays disconnected without deployment keys", async () => {
    useAlpacaStore.getState().connect(session);
    await probeAlpacaServer(vi.fn(async () => reply({ server: true })));
    expect(useAlpacaStore.getState().source).toBe("session");
    expect(alpacaRequestAuth()).toEqual({ credentials: session });
    useAlpacaStore.getState().disconnect(); resetAlpacaServerProbe();
    await probeAlpacaServer(vi.fn(async () => { throw new Error("offline"); }));
    expect(useAlpacaStore.getState()).toMatchObject({ server: false, enabled: false });
    expect(() => useAlpacaStore.getState().connectServer()).toThrow(/no Alpaca credentials/);
  });
});

describe("IexPoller", () => {
  const poller = (fetcher: typeof fetch, hidden = () => false) => { const h = host(); return { h, poll: new IexPoller(h, fetcher, hidden) }; };
  it("emits daily, minute and trade updates once, attaches the IEX daily reference and never asks for session keys", async () => {
    let current = snapshot(0);
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => reply({ snapshots: { AAPL: current } }));
    const { h, poll } = poller(fetcher as unknown as typeof fetch);
    poll.setSymbols(["IEX:AAPL", "BINANCE:BTCUSDT"]); poll.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(String(fetcher.mock.calls[0][1]?.body))).toEqual({ action: "snapshots", tickers: ["AAPL"] });
    expect(h.subscription).toHaveBeenCalledWith(["IEX:AAPL"], []);
    expect(h.status).toHaveBeenNthCalledWith(1, "connecting", ""); expect(h.status).toHaveBeenNthCalledWith(2, "authenticated", "");
    expect(h.bar.mock.calls.map(([value]) => [value.daily, value.correction])).toEqual([[true, false], [false, false]]);
    expect(h.trade).toHaveBeenCalledExactlyOnceWith({ symbol: "IEX:AAPL", price: 105.5, quantity: 3, time: minute + 30_000, id: "1000", session: { previousClose: 100, high: 112, low: 88 } });
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS);
    expect(fetcher).toHaveBeenCalledTimes(2); expect(h.bar).toHaveBeenCalledTimes(2); expect(h.trade).toHaveBeenCalledTimes(1);
    current = snapshot(0, 108);
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS);
    expect(h.bar.mock.calls.at(-1)?.[0]).toMatchObject({ correction: true, bar: { close: 108 } });
    current = snapshot(1);
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS);
    expect(h.bar.mock.calls.at(-1)?.[0]).toMatchObject({ correction: false, daily: false, bar: { time: minute + 60_000 } });
    expect(h.trade).toHaveBeenCalledTimes(2);
    expect(h.credentials).not.toHaveBeenCalled(); expect(h.gap).not.toHaveBeenCalled();
    poll.stop();
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS * 3);
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it("ignores an older minute bar from a lagging response", async () => {
    let current = snapshot(1);
    const { h, poll } = poller(vi.fn(async () => reply({ snapshots: { AAPL: current } })) as unknown as typeof fetch);
    poll.setSymbols(["IEX:AAPL"]); poll.start();
    await vi.advanceTimersByTimeAsync(0);
    current = { ...snapshot(0), trade: null };
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS);
    expect(h.bar.mock.calls.filter(([value]) => !value.daily).map(([value]) => value.bar.time)).toEqual([minute + 60_000]);
    poll.stop();
  });
  it("reports transient failures as a gap with backoff and stops on credential errors", async () => {
    let status = 200;
    const fetcher = vi.fn(async () => status === 200 ? reply({ snapshots: { AAPL: snapshot() } }) : reply({ error: "Alpaca rate limit reached. Retry later." }, status));
    const { h, poll } = poller(fetcher as unknown as typeof fetch);
    poll.setSymbols(["IEX:AAPL"]); poll.start();
    await vi.advanceTimersByTimeAsync(0);
    status = 503;
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS);
    expect(h.gap).toHaveBeenCalledTimes(1);
    expect(h.status).toHaveBeenLastCalledWith("reconnecting", expect.stringContaining("Retrying"));
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS - 1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(h.gap).toHaveBeenCalledTimes(1);
    status = 200;
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS * 2);
    expect(h.status).toHaveBeenLastCalledWith("authenticated", "");
    status = 401;
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS);
    expect(h.status).toHaveBeenLastCalledWith("error", "Alpaca rate limit reached. Retry later.");
    const calls = fetcher.mock.calls.length;
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS * 10);
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });
  it("invalidates history after a silence longer than a minute and polls background tabs less often", async () => {
    let hidden = false;
    const fetcher = vi.fn(async () => reply({ snapshots: { AAPL: snapshot() } }));
    const { h, poll } = poller(fetcher as unknown as typeof fetch, () => hidden);
    poll.setSymbols(["IEX:AAPL"]); poll.start();
    await vi.advanceTimersByTimeAsync(0);
    hidden = true;
    await vi.advanceTimersByTimeAsync(IEX_POLL_MS);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(IEX_POLL_HIDDEN_MS - 1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(h.gap).not.toHaveBeenCalled();
    // Simulate a throttled timer: the clock jumps without polls in between.
    vi.setSystemTime(Date.now() + 61_000);
    await vi.advanceTimersByTimeAsync(IEX_POLL_HIDDEN_MS);
    expect(h.gap).toHaveBeenCalledTimes(1);
    poll.stop();
  });
  it("caps one request at 100 symbols and polls immediately when the set changes", async () => {
    const fetcher = vi.fn(async () => reply({ snapshots: {} }));
    const { h, poll } = poller(fetcher as unknown as typeof fetch);
    const symbols = Array.from({ length: 102 }, (_, i) => `IEX:T${i}`);
    poll.setSymbols(symbols); poll.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body)).tickers).toHaveLength(100);
    expect(h.subscription).toHaveBeenLastCalledWith(symbols.slice(0, 100), ["IEX:T100", "IEX:T101"]);
    poll.setSymbols(["IEX:AAPL"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String((fetcher.mock.calls[1] as unknown as [string, RequestInit])[1].body)).tickers).toEqual(["AAPL"]);
    poll.stop();
  });
});

describe("MarketService with server keys", () => {
  let service: MarketService | null = null;
  afterEach(() => { service?.stop(); service = null; });
  it("loads history without credentials in the body and publishes polled quotes with the IEX daily reference", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sockets: string[] = [];
    vi.stubGlobal("WebSocket", class { readyState = 0; constructor(url: string) { sockets.push(url); } send() {} close() {} });
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== "/api/alpaca") return reply({}, 404);
      const body = JSON.parse(String(init?.body));
      return body.action === "snapshots" ? reply({ snapshots: { AAPL: snapshot(1) } }) : reply({ bars: [ohlcv(0), ohlcv(1)], nextPage: null });
    });
    vi.stubGlobal("fetch", fetcher);
    useChartStore.getState().set({ symbol: "IEX:AAPL", timeframe: "1m", quotes: {}, candles: [], trades: [] });
    useAlpacaStore.setState({ server: true }); useAlpacaStore.getState().connectServer();
    service = new MarketService();
    service.start(["IEX:AAPL"], "auto");
    expect(await service.history("IEX:AAPL", "1m", 2)).toEqual([ohlcv(0), ohlcv(1)]);
    await vi.advanceTimersByTimeAsync(0);
    const bodies = fetcher.mock.calls.filter(([url]) => url === "/api/alpaca").map(([, init]) => JSON.parse(String(init?.body)));
    expect(bodies.find(body => body.ticker === "AAPL")).not.toHaveProperty("credentials");
    expect(bodies.some(body => body.action === "snapshots")).toBe(true);
    expect(sockets.some(url => url.includes("alpaca"))).toBe(false);
    const quote = useChartStore.getState().quotes["IEX:AAPL"];
    expect(quote).toMatchObject({ price: 105.5, change: 5.5, high: 112, low: 88 });
    expect(quote.metrics?.range.period).toBe("session");
    expect(useAlpacaStore.getState().status).toBe("authenticated");
  });
});

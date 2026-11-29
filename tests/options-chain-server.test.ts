import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearOptionsChainCache,
  optionsChainRequest,
  parseDeribitInstrument,
} from "@/lib/server/optionsChain";
import { GET } from "@/app/api/options-chain/route";

function deribitPayload(spot = 90000) {
  return {
    result: [
      {
        instrument_name: "BTC-26DEC26-95000-C",
        open_interest: 500,
        volume: 120,
        mark_iv: 55,
        bid_price: 0.04,
        ask_price: 0.045,
        mark_price: 0.042,
        underlying_price: spot,
      },
      {
        instrument_name: "BTC-26DEC26-85000-P",
        open_interest: 620,
        volume: 140,
        mark_iv: 60,
        bid_price: 0.035,
        ask_price: 0.04,
        mark_price: 0.038,
        underlying_price: spot,
      },
    ],
  };
}

describe("optionsChain server resilience, coalescing & route validation", () => {
  afterEach(() => {
    clearOptionsChainCache();
  });

  it("coalesces concurrent identical requests into a single upstream fetch", async () => {
    let calls = 0;
    const mockFetch = vi.fn(async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 25));
      return new Response(JSON.stringify(deribitPayload(90000)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const now = Date.UTC(2026, 10, 29, 12, 0, 0);
    const [a, b] = await Promise.all([
      optionsChainRequest("BTCUSDT", "near", undefined, mockFetch, now),
      optionsChainRequest("BTCUSDT", "near", undefined, mockFetch, now),
    ]);

    expect(calls).toBe(1);
    expect(a.callWall?.strike).toBe(95000);
    expect(b.putWall?.strike).toBe(85000);
  });

  it("serves stale cached walls when upstream fails transiently within the stale window", async () => {
    const okFetch = vi.fn(async () =>
      new Response(JSON.stringify(deribitPayload(91000)), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const t0 = Date.UTC(2026, 10, 29, 12, 0, 0);
    const initial = await optionsChainRequest("BTCUSDT", "near", undefined, okFetch, t0);
    expect(initial.callWall?.strike).toBe(95000);

    // 3 minutes later (> 90s fresh TTL, < 15m stale-on-error TTL), upstream fails
    const failFetch = vi.fn(async () => new Response("upstream down", { status: 503 })) as unknown as typeof fetch;
    const stale = await optionsChainRequest("BTCUSDT", "near", undefined, failFetch, t0 + 180_000);
    expect(stale.callWall?.strike).toBe(95000);
    expect(stale.putWall?.strike).toBe(85000);
  });

  it("rejects malformed expiry query parameters at the /api/options-chain route boundary", async () => {
    const req = new Request("http://localhost:3000/api/options-chain?symbol=SPY&expiry=../../etc/passwd");
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it("parses valid Deribit instrument names and rejects malformed inputs", () => {
    expect(parseDeribitInstrument("BTC-26MAR27-40000-C")).toEqual({
      currency: "BTC",
      expiration: "2027-03-26",
      strike: 40000,
      optionType: "call",
    });
    expect(parseDeribitInstrument("ETH-4DEC26-3200.5-P")?.optionType).toBe("put");
    expect(parseDeribitInstrument("INVALID-INSTRUMENT")).toBeNull();
    expect(parseDeribitInstrument("BTC-26FOO27-40000-C")).toBeNull();
  });
});

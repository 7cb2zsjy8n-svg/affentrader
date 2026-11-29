import { describe, expect, it, beforeEach } from "vitest";
import type { AiChartAnalysisReport } from "@/lib/analysis/aiChartAnalysis";
import { stageAiTradeTicket } from "@/lib/analysis/stageAiTradeTicket";
import { useChartStore } from "@/stores/useChartStore";
import { usePaperStore } from "@/stores/usePaperStore";
import { clearHyperliquidCache, hyperliquidCandles } from "@/lib/server/hyperliquid";
import { clearYahooCache, yahooChart } from "@/lib/server/yahoo";

function makeReport(overrides?: Partial<AiChartAnalysisReport>): AiChartAnalysisReport {
  return {
    symbol: "BTCUSDT",
    timeframe: "1h",
    analyzedAt: Date.now(),
    barCount: 120,
    lastPrice: 100,
    bias: "bullish",
    setupQuality: "A+",
    confidence: 78,
    regimeLabel: "Uptrend",
    ema20: 99,
    ema50: 97,
    ema200: 92,
    rsi14: 58,
    rsiDivergence: null,
    adx14: 28,
    efficiencyRatio: 0.62,
    relativeVolume: 1.35,
    atr14: 2,
    atrPct: 2,
    volatilityRegime: "normal",
    volumePoc: 99,
    swings: [],
    structureBreak: null,
    trendlines: [],
    zones: [],
    levels: [],
    patterns: [],
    headline: "Test Headline",
    bullets: ["Bullish BOS"],
    optionsConfluence: null,
    tradePlan: {
      direction: "long",
      entryMode: "pullback",
      entryLow: 99.5,
      entryHigh: 100.5,
      entryMid: 100,
      stopLoss: 96,
      target1: 108,
      target2: 112,
      trailAtrMultiple: 1.5,
      riskReward1: 2.0,
      riskReward2: 3.0,
      rationale: "Pullback into demand",
    },
    ...overrides,
  };
}

describe("stageAiTradeTicket", () => {
  beforeEach(() => {
    useChartStore.setState({ bottomOpen: false, bottomTab: "overview", toasts: [] });
    usePaperStore.getState().setTicket({
      side: "buy",
      type: "market",
      price: undefined,
      stopLoss: undefined,
      takeProfit: undefined,
      quantity: 1,
    });
  });

  it("stages a risk-sized limit long order and opens the paper trading dock", () => {
    const ok = stageAiTradeTicket(makeReport(), 0.01);
    expect(ok).toBe(true);

    const ticket = usePaperStore.getState().ticket;
    expect(ticket.side).toBe("buy");
    expect(ticket.type).toBe("limit");
    expect(ticket.price).toBe(100);
    expect(ticket.stopLoss).toBe(96);
    expect(ticket.takeProfit).toBe(108);
    expect(ticket.quantity).toBeGreaterThan(0);

    const chart = useChartStore.getState();
    expect(chart.bottomOpen).toBe(true);
    expect(chart.bottomTab).toBe("trading");
  });

  it("stages a market short order without limit price when entryMode is breakout", () => {
    const ok = stageAiTradeTicket(
      makeReport({
        bias: "bearish",
        tradePlan: {
          direction: "short",
          entryMode: "breakout",
          entryLow: 99.5,
          entryHigh: 100.5,
          entryMid: 100,
          stopLoss: 104,
          target1: 92,
          target2: 88,
          trailAtrMultiple: 1.5,
          riskReward1: 2.0,
          riskReward2: 3.0,
          rationale: "Bearish breakdown",
        },
      }),
    );
    expect(ok).toBe(true);
    const ticket = usePaperStore.getState().ticket;
    expect(ticket.side).toBe("sell");
    expect(ticket.type).toBe("market");
    expect(ticket.price).toBeUndefined();
    expect(ticket.stopLoss).toBe(104);
    expect(ticket.takeProfit).toBe(92);
  });

  it("rejects missing, non-finite, or directionally inverted brackets without mutating state", () => {
    expect(stageAiTradeTicket(makeReport({ tradePlan: null }))).toBe(false);
    expect(
      stageAiTradeTicket(
        makeReport({
          tradePlan: {
            direction: "long",
            entryMode: "breakout",
            entryLow: 100,
            entryHigh: 100,
            entryMid: 100,
            stopLoss: 105, // inverted SL above entry for long
            target1: 110,
            target2: 115,
            trailAtrMultiple: 1.5,
            riskReward1: 2,
            riskReward2: 3,
            rationale: "invalid",
          },
        }),
      ),
    ).toBe(false);
    expect(useChartStore.getState().bottomOpen).toBe(false);
  });
});

describe("server client in-flight coalescing", () => {
  beforeEach(() => {
    clearHyperliquidCache();
    clearYahooCache();
  });

  it("coalesces concurrent hyperliquidCandles requests for the same window", async () => {
    let calls = 0;
    const now = Date.now();
    const fetcher = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify([{ t: now - 60_000, o: "100", h: "101", l: "99", c: "100.5", v: "10" }]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const req = { coin: "BTC", interval: "1m", startTime: now - 300_000, endTime: now - 60_000 };
    const [a, b] = await Promise.all([hyperliquidCandles(req, fetcher), hyperliquidCandles(req, fetcher)]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
  });

  it("coalesces concurrent yahooChart requests for the same window", async () => {
    let calls = 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const payload = {
      chart: {
        result: [
          {
            meta: { symbol: "AAPL", currency: "USD", exchangeName: "NMS" },
            timestamp: [nowSec - 3600],
            indicators: {
              quote: [{ open: [200], high: [202], low: [199], close: [201], volume: [1000] }],
            },
          },
        ],
        error: null,
      },
    };
    const fetcher = (async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const req = { ticker: "AAPL", interval: "1h", period1: nowSec - 86_400, period2: nowSec, extended: false };
    const [a, b] = await Promise.all([yahooChart(req, fetcher), yahooChart(req, fetcher)]);
    expect(calls).toBe(1);
    expect(a.bars.length).toBe(b.bars.length);
    expect(a.bars.length).toBe(1);
  });
});

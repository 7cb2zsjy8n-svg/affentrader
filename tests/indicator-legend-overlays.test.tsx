// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { IndicatorChips, IndicatorPicker } from "@/components/Indicators";
import { stageAiTradeTicket } from "@/lib/analysis/stageAiTradeTicket";
import { analyzeChart } from "@/lib/analysis/aiChartAnalysis";
import { useChartStore } from "@/stores/useChartStore";
import { usePaperStore } from "@/stores/usePaperStore";

describe("IndicatorChips & IndicatorPicker Pro-Overlays (Optionsflow, AI Chartanalyse, Pattern Recognition)", () => {
  beforeEach(() => {
    useChartStore.setState({
      symbol: "YF:SPY",
      indicators: [],
      indicatorsOpen: false,
      indicatorsSmartTab: null,
      optionsWallsOn: false,
      aiAnalysisOn: false,
      aiAnalysisReport: null,
      patternsOn: false,
      patternHits: [],
      legendCollapsed: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders Optionsflow, AI Analyse and Patterns chips even with zero regular indicators and disables each in 1 click", () => {
    useChartStore.setState({
      optionsWallsOn: true,
      aiAnalysisOn: true,
      patternsOn: true,
    });

    render(<IndicatorChips />);

    expect(screen.getByText(/Optionsflow · SPY/)).toBeTruthy();
    expect(screen.getByText(/AI Analyse/)).toBeTruthy();
    expect(screen.getByText(/Patterns/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Put/Call Walls deaktivieren" }));
    expect(useChartStore.getState().optionsWallsOn).toBe(false);
    expect(screen.queryByText(/Optionsflow/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "AI Chartanalyse deaktivieren" }));
    expect(useChartStore.getState().aiAnalysisOn).toBe(false);
    expect(useChartStore.getState().aiAnalysisReport).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Pattern Recognition deaktivieren" }));
    expect(useChartStore.getState().patternsOn).toBe(false);
    expect(screen.queryByText(/Patterns/)).toBeNull();
  });

  it("includes active Optionsflow, AI Analyse and Patterns in the collapsed legend badge count", () => {
    useChartStore.setState({
      optionsWallsOn: true,
      aiAnalysisOn: true,
      patternsOn: true,
      legendCollapsed: true,
    });

    render(<IndicatorChips />);
    const foldBtn = screen.getByRole("button", { name: "Show indicator legend" });
    expect(foldBtn.textContent).toContain("3");
  });

  it("renders highlighted Pro-Overlays banner at top of IndicatorPicker modal and toggles all 3 features cleanly", () => {
    useChartStore.setState({ indicatorsOpen: true });

    render(<IndicatorPicker />);

    const banner = screen.getByRole("region", { name: "Smart-Analyse & Overlays" });
    const optBtn = within(banner).getByRole("button", { name: /Put\/Call Walls/ });
    const aiBtn = within(banner).getByRole("button", { name: /Struktur, OB/ });
    const patBtn = within(banner).getByRole("button", { name: /Candle- & Chart-Muster/ });

    expect(optBtn.getAttribute("aria-pressed")).toBe("false");
    expect(aiBtn.getAttribute("aria-pressed")).toBe("false");
    expect(patBtn.getAttribute("aria-pressed")).toBe("false");

    // Enabling Optionsflow turns it on and closes modal for instant chart view
    fireEvent.click(optBtn);
    expect(useChartStore.getState().optionsWallsOn).toBe(true);
    expect(useChartStore.getState().indicatorsOpen).toBe(false);

    // Re-open modal and toggle Pattern Recognition on
    useChartStore.setState({ indicatorsOpen: true });
    cleanup();
    render(<IndicatorPicker />);
    const banner2 = screen.getByRole("region", { name: "Smart-Analyse & Overlays" });
    expect(within(banner2).getByRole("button", { name: /Put\/Call Walls/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(banner2).getByRole("button", { name: /Candle- & Chart-Muster/ }));
    expect(useChartStore.getState().patternsOn).toBe(true);
    expect(useChartStore.getState().indicatorsOpen).toBe(false);
  });

  it("opens full inline settings for Optionsflow, AI Chartanalyse, and Pattern Recognition directly from IndicatorPicker", () => {
    useChartStore.setState({ indicatorsOpen: true });
    render(<IndicatorPicker />);

    // 1. Optionsflow settings
    fireEvent.click(screen.getByRole("button", { name: "Optionsflow Einstellungen" }));
    const settingsRegion = screen.getByRole("region", { name: "Pro-Overlay Einstellungen" });
    const gammaToggle = within(settingsRegion).getByLabelText("Gamma Flip (Zero Gamma)") as HTMLInputElement;
    const prevGamma = gammaToggle.checked;
    fireEvent.click(gammaToggle);
    expect(useChartStore.getState().optionsWallsConfig.showGammaFlip).toBe(!prevGamma);

    // 2. AI Chartanalyse settings
    fireEvent.click(screen.getByRole("button", { name: "AI Chartanalyse Einstellungen" }));
    const fibLayerBtn = within(screen.getByRole("region", { name: "Pro-Overlay Einstellungen" })).getByRole("button", {
      name: "Fib Pocket",
    });
    const prevFib = useChartStore.getState().aiAnalysisLayers.fib;
    fireEvent.click(fibLayerBtn);
    expect(useChartStore.getState().aiAnalysisLayers.fib).toBe(!prevFib);

    // 3. Pattern Recognition settings
    fireEvent.click(screen.getByRole("button", { name: "Pattern Recognition Einstellungen" }));
    const candleToggle = within(screen.getByRole("region", { name: "Pro-Overlay Einstellungen" })).getByLabelText(
      "Candlestick-Muster",
    ) as HTMLInputElement;
    const prevCandle = candleToggle.checked;
    fireEvent.click(candleToggle);
    expect(useChartStore.getState().patternOptions.candlestick).toBe(!prevCandle);

    // Return back to regular indicators list
    fireEvent.click(within(screen.getByRole("region", { name: "Pro-Overlay Einstellungen" })).getByRole("button", { name: "Indikatoren" }));
    expect(screen.queryByRole("region", { name: "Pro-Overlay Einstellungen" })).toBeNull();
  });

  it("jumps directly to the overlay's settings tab when clicking its legend chip on mobile (no visible desktop button)", () => {
    useChartStore.setState({ optionsWallsOn: true, indicatorsOpen: false, indicatorsSmartTab: null });
    render(<IndicatorChips />);
    fireEvent.click(screen.getByText(/Optionsflow · SPY/));
    expect(useChartStore.getState().indicatorsOpen).toBe(true);
    expect(useChartStore.getState().indicatorsSmartTab).toBe("options");
  });

  it("stages a 1%-risk pre-filled Paper Trading ticket directly from an AI Chartanalyse v2 breakout plan", () => {
    const bars = [];
    let p = 100;
    for (let i = 0; i < 160; i++) {
      const isCons = i >= 136 && i < 159;
      const isBrk = i === 159;
      const open = p;
      const delta = isBrk
        ? 9.5
        : isCons
          ? Math.sin(i * 1.4) * 0.9
          : 0.65 + Math.sin(i / 4.2) * 3.4 * 0.35 + (i === 115 ? -1.2 : i === 116 ? 6.0 : 0);
      const close = Math.max(15, open + delta);
      bars.push({
        time: 1_730_000_000 + i * 86_400,
        open,
        high: Math.max(open, close) + 1.0,
        low: Math.max(1, Math.min(open, close) - 1.0),
        close,
        volume: isBrk ? 4800 : 1200 + (i % 10) * 180,
      });
      p = close;
    }
    const report = analyzeChart({ symbol: "YF:SPY", timeframe: "1D", bars });
    expect(report.tradePlan).not.toBeNull();

    useChartStore.setState({ bottomOpen: false, bottomTab: "terminal" });
    const staged = stageAiTradeTicket(report, 0.01);
    expect(staged).toBe(true);

    const ticket = usePaperStore.getState().ticket;
    expect(ticket.side).toBe("buy");
    expect(ticket.type).toBe("market");
    expect(ticket.stopLoss).toBeLessThan(report.tradePlan!.entryMid);
    expect(ticket.takeProfit).toBeGreaterThan(report.tradePlan!.entryMid);
    expect(ticket.quantity).toBeGreaterThan(0);
    expect(useChartStore.getState().bottomOpen).toBe(true);
    expect(useChartStore.getState().bottomTab).toBe("trading");
  });
});


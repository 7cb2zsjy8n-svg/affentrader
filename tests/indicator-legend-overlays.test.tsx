// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { IndicatorChips, IndicatorPicker } from "@/components/Indicators";
import { useChartStore } from "@/stores/useChartStore";

describe("IndicatorChips & IndicatorPicker Pro-Overlays (Optionsflow, AI Chartanalyse, Pattern Recognition)", () => {
  beforeEach(() => {
    useChartStore.setState({
      symbol: "YF:SPY",
      indicators: [],
      indicatorsOpen: false,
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
    const optBtn = within(banner).getByRole("button", { name: /Optionsflow/ });
    const aiBtn = within(banner).getByRole("button", { name: /AI Chartanalyse/ });
    const patBtn = within(banner).getByRole("button", { name: /Pattern Recognition/ });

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
    expect(within(banner2).getByRole("button", { name: /Optionsflow/ }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(banner2).getByRole("button", { name: /Pattern Recognition/ }));
    expect(useChartStore.getState().patternsOn).toBe(true);
    expect(useChartStore.getState().indicatorsOpen).toBe(false);
  });
});


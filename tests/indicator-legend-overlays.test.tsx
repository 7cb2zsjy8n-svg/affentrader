// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { IndicatorChips } from "@/components/Indicators";
import { useChartStore } from "@/stores/useChartStore";

describe("IndicatorChips quick-disable for Put/Call Walls & AI Chartanalyse", () => {
  beforeEach(() => {
    useChartStore.setState({
      symbol: "YF:SPY",
      indicators: [],
      optionsWallsOn: false,
      aiAnalysisOn: false,
      aiAnalysisReport: null,
      legendCollapsed: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders Put/Call Walls and AI Analyse chips even when no regular indicators are active and disables them in 1 click", () => {
    useChartStore.setState({
      optionsWallsOn: true,
      aiAnalysisOn: true,
    });

    render(<IndicatorChips />);

    expect(screen.getByText(/Put\/Call Walls · SPY/)).toBeTruthy();
    expect(screen.getByText(/AI Analyse/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Put/Call Walls deaktivieren" }));
    expect(useChartStore.getState().optionsWallsOn).toBe(false);
    expect(screen.queryByText(/Put\/Call Walls/)).toBeNull();
    expect(screen.getByText(/AI Analyse/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "AI Chartanalyse deaktivieren" }));
    expect(useChartStore.getState().aiAnalysisOn).toBe(false);
    expect(useChartStore.getState().aiAnalysisReport).toBeNull();
    expect(screen.queryByText(/AI Analyse/)).toBeNull();
  });

  it("includes active Walls and AI Analyse in the collapsed legend badge count", () => {
    useChartStore.setState({
      optionsWallsOn: true,
      aiAnalysisOn: true,
      legendCollapsed: true,
    });

    render(<IndicatorChips />);
    const foldBtn = screen.getByRole("button", { name: "Show indicator legend" });
    expect(foldBtn.textContent).toContain("2");
  });
});

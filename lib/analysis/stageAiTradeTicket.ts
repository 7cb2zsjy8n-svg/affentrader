import type { AiChartAnalysisReport } from "@/lib/analysis/aiChartAnalysis";
import { equityOf } from "@/lib/trading/broker";
import { calculateRiskPositionSize } from "@/lib/trading/riskSizing";
import { activeAccount, usePaperStore } from "@/stores/usePaperStore";
import { useChartStore } from "@/stores/useChartStore";

function roundTradePrice(p: number): number {
  const abs = Math.abs(p);
  if (abs >= 1000) return Number(p.toFixed(1));
  if (abs >= 10) return Number(p.toFixed(2));
  if (abs >= 1) return Number(p.toFixed(3));
  return Number(p.toFixed(5));
}

/**
 * Pre-fills the Paper Trading order ticket directly from an AI Chartanalyse v2 trade plan,
 * sizing the position automatically to 1% account risk (when equity & stop distance are valid),
 * and opens the bottom Paper Trading dock.
 */
export function stageAiTradeTicket(report: AiChartAnalysisReport, riskPct = 0.01): boolean {
  const plan = report.tradePlan;
  if (!plan) return false;

  const side = plan.direction === "long" ? "buy" : "sell";
  const entry = roundTradePrice(plan.entryMid);
  const stopLoss = roundTradePrice(plan.stopLoss);
  const takeProfit = roundTradePrice(plan.target1);
  if (
    !Number.isFinite(entry) ||
    !Number.isFinite(stopLoss) ||
    !Number.isFinite(takeProfit) ||
    entry <= 0 ||
    stopLoss <= 0 ||
    takeProfit <= 0
  ) {
    return false;
  }
  const validBracket =
    side === "buy" ? stopLoss < entry && takeProfit > entry : stopLoss > entry && takeProfit < entry;
  if (!validBracket) return false;

  const safeRiskPct = Number.isFinite(riskPct) && riskPct > 0 && riskPct < 0.5 ? riskPct : 0.01;
  const paperState = usePaperStore.getState();
  const account = activeAccount(paperState);
  const equity = equityOf(account, paperState.prices);

  const riskAmount = equity > 0 ? equity * safeRiskPct : 0;
  const sized =
    riskAmount > 0
      ? calculateRiskPositionSize({
          side,
          entryPrice: entry,
          stopLoss,
          takeProfit,
          accountEquity: equity,
          riskAmount,
          feeRate: account.feeRate,
        })
      : null;

  const quantity = sized?.ok && sized.quantity > 0 ? sized.quantity : paperState.ticket.quantity;

  paperState.setTicket({
    side,
    type: plan.entryMode === "pullback" ? "limit" : "market",
    price: plan.entryMode === "pullback" ? entry : undefined,
    stopPrice: undefined,
    stopLoss,
    takeProfit,
    quantity,
    reduceOnly: false,
    exitLevels: undefined,
  });

  const chart = useChartStore.getState();
  chart.set({ bottomOpen: true, bottomTab: "trading" });
  chart.toast(
    `AI ${report.setupQuality} ${plan.direction === "long" ? "Long" : "Short"}-Ticket vorbefüllt`,
    `Entry $${entry} · SL $${stopLoss} · TP1 $${takeProfit}${sized?.ok ? ` · ${(safeRiskPct * 100).toFixed(0)}% Risiko` : ""}`,
  );
  return true;
}

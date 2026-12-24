import type { Analysis, TradePlan } from "../analysis.ts";

const none: TradePlan = { entry: null, stop: null, targets: [], rr: null, rr_verdict: null, at_target: null, notes: [] };

export function analysis(ticker = "NVDA", change: Partial<Analysis> = {}): Analysis {
  return {
    label: ticker, date: "2026-12-22", close: 100, change_pct: 1.5, source: "测试行情", warning: null,
    regime: { name: "稳定下跌·反弹中", clock60: { hour: "5 点钟" }, clock20: { hour: "4 点钟" } },
    lean: {
      label: "明显偏空",
      flips: [
        { line: "EMA20", price: 98, toward: "空", text: "收盘跌破 EMA20（98.00）" },
        { line: "MA20", price: 110, toward: "多", text: "收盘站上 MA20 的抵扣价（110.00）" },
      ],
      after: { days: 10, label: "偏空" },
    },
    play: { text: "不抄底。" },
    trade_plan: {
      flat: { ...none, notes: ["空仓不进场：不抄底"] },
      holding: { ...none, stop: { price: 95, reason: "跌破就走。出处说明", rule: "P18" } },
    },
    ma200: { available: true, value: 120, distance_pct: -16.7, stance: "空仓", agrees: true },
    earnings: { available: false },
    ...change,
  };
}

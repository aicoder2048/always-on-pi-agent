import type { Analysis, TradePlan } from "./analysis.ts";
import type { State } from "./state.ts";

export const caution = "历史回测没找到这套方法可验证的优势。只当参考，不是投资建议。";

/** 和归雁工作台的措辞一致。说的是均线往哪走，不预测涨跌。 */
const calls: Record<Analysis["lean"]["label"], string> = {
  明显偏多: "均线向上：回撤是加仓机会，不是离场信号",
  偏多: "均线偏向上：回撤多半是加仓机会，先别急着走",
  不明: "均线方向不明：不押方向，按打法的价位做",
  偏空: "均线偏向下：反弹多半是减仓机会，先别急着抄底",
  明显偏空: "均线向下：反弹是减仓机会，不是抄底机会",
};
/** 进场条件今天就算齐了的规则，其余的要等触发价。 */
const ready = new Set(["P2", "P14", "P21"]);

const signed = (value: number) => (value >= 0 ? "+" : "") + value.toFixed(1) + "%";

export function flatVerdict({ entry, rr_verdict }: TradePlan) {
  if (!entry || (rr_verdict === "不做" && !entry.far)) return "不做";
  return ready.has(entry.rule) ? "可以做" : "等";
}

function planLines(plan: TradePlan, at: (price: number) => string) {
  const { entry, stop, targets, rr, rr_verdict, at_target, notes } = plan;
  return [
    entry && `进场　${entry.price == null ? "" : at(entry.price) + "，"}${entry.condition}`,
    // 第一句是条件，后面是出处说明，手机上不显示。
    stop && `止损　${stop.price == null ? "" : at(stop.price) + "，"}${stop.reason.split("。")[0]}`,
    targets.length > 0 && `目标　${targets.map(({ price, kind }) => `${kind} ${at(price)}`).join("；")}`,
    rr != null && (entry?.far ? "盈亏比　触发价离现价还远，到时重算" : `盈亏比　${rr.toFixed(1)}:1，${rr_verdict}（不到 3:1 不做）`),
    at_target,
    ...notes,
  ].filter(Boolean).map((line) => "• " + line);
}

/** 一只股票的结论，手机上一屏多能看完。数字全部来自脚本。 */
export function reportText(a: Analysis) {
  const at = (price: number) => `${price.toFixed(2)}（${signed((price / a.close - 1) * 100)}）`;
  const flips = (toward: "多" | "空") =>
    a.lean.flips.filter((flip) => flip.toward === toward)
      .sort((x, y) => Math.abs(x.price - a.close) - Math.abs(y.price - a.close)).slice(0, 2)
      .map(({ text, price }) => `${toward === "多" ? "↑ 转多" : "↓ 转空"}　${text}，离现价 ${signed((price / a.close - 1) * 100)}`);
  const { flat, holding } = a.trade_plan;
  const { ma200, earnings } = a;
  return [
    `🪿 ${a.label} · ${a.date} 收盘 ${a.close.toFixed(2)}（${signed(a.change_pct)}）`,
    a.warning && "⚠️ " + a.warning,
    "",
    `大方向　${a.lean.label}。${calls[a.lean.label]}`,
    `趋势　${a.regime.name}（60 线 ${a.regime.clock60.hour}，20 线 ${a.regime.clock20.hour}）`,
    `打法　${a.play.text}`,
    "",
    `空仓　${flatVerdict(flat)}`,
    ...planLines({ ...flat, at_target: null }, at),
    "",
    "持仓",
    ...planLines({ ...holding, notes: holding.notes.filter((note) => !flat.notes.includes(note)) }, at),
    "",
    "什么价位会改变判断",
    ...flips("多"),
    ...flips("空"),
    `价格不变 ${a.lean.after.days} 天后　${a.lean.after.label}`,
    "",
    ma200.available && `MA200 对照　${ma200.stance}，和双均线${ma200.agrees ? "一致" : "不一致"}（MA200 在 ${ma200.value.toFixed(2)}）`,
    earnings.available && earnings.next && `下次财报　${earnings.next}（${earnings.days_to_next} 个交易日后）`,
    `数据　${a.source}`,
    caution,
  ].filter((line) => typeof line === "string").join("\n");
}

/** 自选股里的一行。`changed` 只在上一个交易日的判断不同时出现。 */
export function watchLine(ticker: string, seen: State["seen"][string] | undefined) {
  if (!seen) return `${ticker} · 还没看过`;
  const { previous: old, name, lean, close } = seen;
  const line = `${ticker} ${close.toFixed(2)} · ${lean} · ${name}`;
  return old && (old.name !== name || old.lean !== lean) ? `🔔 ${line}\n　　原来　${old.lean} · ${old.name}（${old.date}）` : line;
}

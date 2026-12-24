const clock = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function local(time: number) {
  return clock.format(time);
}

export function resolveTime(input: string, now: number): number | string {
  const delay = /^(\d+)\s*(分钟|小时|天|秒)后$/.exec(input);
  if (delay) {
    const seconds = new Map([["秒", 1], ["分钟", 60], ["小时", 3600], ["天", 86400]]);
    const time = now + Number(delay[1]) * seconds.get(delay[2])! * 1000;
    return time > now && time <= 253402300799999 ? time : "请给出有效的正数时长。";
  }
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)(:\d\d)?$/.exec(input);
  if (!match) return "请给出时长（如 14 分钟后）或洛杉矶日期时间 YYYY-MM-DD HH:mm。";
  const wall = `${match[1]} ${match[2]}${match[3] ?? ":00"}`;
  // 洛杉矶的标准时间和夏令时分别回算，跳过的时刻无匹配，回拨时可能匹配两次。
  const candidates = ["-07:00", "-08:00"].map(offset => Date.parse(wall.replace(" ", "T") + offset))
    .filter(time => Number.isFinite(time) && local(time) === wall);
  if (!candidates.length) return "洛杉矶没有这个日期或时刻，请换一个时间。";
  if (candidates.length > 1) return "夏令时回拨，这个时刻出现两次，请改用相对时长。";
  return candidates[0] > now ? candidates[0] : "请指定未来的时间。";
}

import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

// 只看写法，提醒用户留意。故意隐藏的查不出来，所以结果只说「没发现」，不说「安全」。
const rules: [what: string, pattern: RegExp][] = [
  ["联网", /\bfetch\s*\(|\bWebSocket\b|\bEventSource\b|\bXMLHttpRequest\b|["'](?:node:)?(?:https?|http2|net|tls|dgram|undici)["']/],
  ["读写电脑上的文件", /["'](?:node:)?fs(?:\/promises)?["']/],
  ["运行其他程序", /["'](?:node:)?(?:child_process|cluster|worker_threads)["']/],
  ["执行临时拼出的代码", /\beval\s*\(|\bnew\s+Function\b|["'](?:node:)?vm["']/],
  ["读环境变量（可能含密钥）", /\bprocess\s*(?:\.\s*env\b|\[)/],
  ["绕过宿主直接打开数据库", /["']node:sqlite["']|\bopenDb\b/],
  ["运行时才决定加载什么代码", /\bimport\s*\(|\bcreateRequire\b|\brequire\s*\(/],
];

/** 应用里每种需要留意的写法出现在哪里。测试也看，单独标出，因为装上后 `just test` 会运行它们。 */
export function scan(app: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of readdirSync(app, { recursive: true, withFileTypes: true })) {
    const path = relative(app, join(file.parentPath, file.name));
    if (!file.isFile() || /\.(md|json)$/.test(path)) continue;
    readFileSync(join(app, path), "utf8").split("\n").forEach((line, i) => {
      for (const [what, pattern] of rules) {
        if (!pattern.test(line)) continue;
        const key = path.startsWith("tests/") ? "测试里" + what : what;
        found.set(key, [...(found.get(key) ?? []), `${path}:${i + 1}`]);
      }
    });
  }
  return found;
}

/** 写成给人看的几行。`before` 是修改前的结果，用来标出这次新增的。 */
export function describe(found: Map<string, string[]>, before?: Map<string, string[]>) {
  const lines = [...found].map(
    ([what, places]) =>
      `${before && !before.has(what) ? "这次新增　" : ""}${what}（${places.slice(0, 3).join("、")}${places.length > 3 ? ` 等 ${places.length} 处` : ""}）`,
  );
  const absent = rules.map(([what]) => what).filter((what) => !found.has(what));
  if (absent.length) lines.push("没发现　" + absent.join("、"));
  return lines;
}

const meanings: Record<string, string> = {
  jobs: "在后台执行任务", mail: "把结果放进 Inbox", deliver: "主动弹出或推送消息", storage: "在青鸟的数据库里存自己的数据",
  files: "读自己的数据文件", web: "提供本机网页", telegram: "收发 Telegram", tools: "给青鸟加工具", model: "调用大模型",
  tts: "合成语音", database: "自建数据表，也碰得到青鸟数据库里的其他内容", sessions: "操作任何聊天会话", goals: "参与目标",
  authorization: "请求平台逐次授权", apps: "安装和更换其他应用",
};
export const explain = (capability: string) => `${meanings[capability] ?? "未知能力"}（${capability}）`;

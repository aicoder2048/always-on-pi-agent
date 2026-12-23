import { existsSync } from "node:fs";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { readText } from "../../runtime/app-api.ts";

const Text = Type.String({ pattern: "\\S" });

/** 一份应用需求。`build_app` 的参数和任务文本用同一个形状。 */
export const Request = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z][a-z0-9_]*$", description: "应用标识，小写字母开头，只含小写字母、数字和下划线" }),
    name: Type.String({ pattern: "\\S", description: "显示名称，如 吃药提醒" }),
    goal: Type.String({ pattern: "\\S", description: "这个应用要做到什么" }),
    details: Type.Array(Text, { description: "已向用户问清的细节，如提醒时间和提醒文字" }),
    channels: Type.Array(Type.Enum(["tui", "telegram", "web"]), { minItems: 1, description: "用到的渠道" }),
    constraints: Type.Array(Text, { description: "限制，如 不联网" }),
  },
  { additionalProperties: false },
);
export type Request = Static<typeof Request>;

// 后一行是宿主测试里的示例应用，重名会让验证必然失败。
const reserved = [
  "bot", "alwayson", "agent", "help",
  "atlas", "bad", "diary", "garden", "good", "hello", "pills", "sly", "stray",
];

/** 在正式目录里运行。标识已被占用时也报错。 */
export function parseRequest(text: string): Request {
  const value: unknown = JSON.parse(text);
  if (!Value.Check(Request, value)) {
    const wrong = Value.Errors(Request, value).map(({ instancePath, message }) => `${instancePath || "/"} ${message}`);
    throw new Error("需求有误，" + wrong.join("，"));
  }
  const { id } = value;
  if (reserved.includes(id)) throw new Error(`标识 ${id} 是保留的名字，请换一个。`);
  const installed: { id: string }[] = JSON.parse(readText("apps/installed.json"));
  if (existsSync("apps/" + id) || installed.some((entry) => entry.id === id))
    throw new Error(`已经有应用 ${id}，请换一个标识。`);
  return value;
}

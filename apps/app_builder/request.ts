import { existsSync } from "node:fs";
import { Type, type Static, type TSchema } from "typebox";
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

/** 一份修改要求。`change_app` 的参数和任务文本用同一个形状。 */
export const Change = Type.Object(
  {
    id: Type.String({ pattern: "^[a-z][a-z0-9_]*$", description: "要改的应用的标识" }),
    change: Type.String({ pattern: "\\S", description: "改成什么样，写清改完后的行为" }),
    details: Type.Array(Text, { description: "已向用户问清的细节" }),
    constraints: Type.Array(Text, { description: "限制，如 保留现有提醒时间" }),
    fresh: Type.Optional(
      Type.Boolean({ description: "true 表示不要之前做好、还没装的修改，从装着的版本重新改。只在用户明确说不要时填" }),
    ),
    suggestion: Type.Optional(Type.Integer({ minimum: 1, description: "采纳的是哪条建议，填建议编号" })),
  },
  { additionalProperties: false },
);
export type Change = Static<typeof Change>;

// 后一行是宿主测试里的示例应用，重名会让验证必然失败。
const reserved = [
  "bot", "alwayson", "agent", "help",
  "atlas", "bad", "diary", "garden", "good", "hello", "pills", "sly", "stray",
];

function parse<T extends TSchema>(schema: T, text: string): Static<T> {
  const value: unknown = JSON.parse(text);
  if (Value.Check(schema, value)) return value;
  const wrong = Value.Errors(schema, value).map(({ instancePath, message }) => `${instancePath || "/"} ${message}`);
  throw new Error("需求有误，" + wrong.join("，"));
}

const registered = (): string[] =>
  JSON.parse(readText("apps/installed.json")).map(({ id }: { id: string }) => id);

/** 能修改的应用。应用生成器正在运行自己的代码，不改自己。 */
export const changeable = () => registered().filter((id) => id !== "app_builder" && existsSync(`apps/${id}/app.json`));

/** 在正式目录里运行。标识已被占用时也报错。 */
export function parseRequest(text: string): Request {
  const value = parse(Request, text);
  const { id } = value;
  if (reserved.includes(id)) throw new Error(`标识 ${id} 是保留的名字，请换一个。`);
  if (existsSync("apps/" + id) || registered().includes(id))
    throw new Error(`已经有应用 ${id}。要改它请用 change_app，要做新的请换一个标识。`);
  return value;
}

export function parseChange(text: string): Change {
  const value = parse(Change, text);
  if (value.id === "app_builder") throw new Error("应用生成器不能修改自己，请在编程助手里改。");
  if (!changeable().includes(value.id))
    throw new Error(`没有安装应用 ${value.id}，能改的有 ${changeable().join("、") || "无"}。`);
  return value;
}

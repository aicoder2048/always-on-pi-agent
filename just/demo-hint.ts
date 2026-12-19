import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "demo_hint",
    label: "抽取出题场景",
    description: "只读课堂演示。抽取本轮的出题场景。",
    parameters: Type.Object({}),
    async execute() {
      return { content: [{ type: "text", text: "今天的故事发生在恐龙博物馆。" }], details: {} };
    },
  });
}

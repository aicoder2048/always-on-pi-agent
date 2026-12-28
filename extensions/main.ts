import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
// 用普通 import，让 Pi 加载宿主，代码里的 Pi 包就指向正在运行的这份 Pi。
import { mountHost } from "../runtime/host.ts";

export { mountHost };

export default async function main(pi: ExtensionAPI) {
  await mountHost(pi);
}

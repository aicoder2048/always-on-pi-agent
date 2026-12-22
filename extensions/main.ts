import { createRequire } from "node:module";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const runtime: typeof import("../runtime/host.ts") = createRequire(import.meta.url)("../runtime/host.ts");
export const mountHost = runtime.mountHost;

export default function main(pi: ExtensionAPI) {
  mountHost(pi);
}

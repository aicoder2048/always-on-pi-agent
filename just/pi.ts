import { main } from "@earendil-works/pi-coding-agent";
import { readText } from "../extensions/config.ts";
import coach from "../extensions/main.ts";

process.title = "pi";
await main(
  ["--models", "", "--system-prompt", readText("prompts/main-agent.system.md"), ...process.argv.slice(2)],
  { extensionFactories: [{ name: "coach", factory: coach, hidden: true }] },
);

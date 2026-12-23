import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fillTemplate, readModel, readText } from "../../runtime/app-api.ts";
import { run, type Sandbox } from "./sandbox.ts";

const home = import.meta.dirname;
export const modelPath = join(home, "models/worker-subagent.md");

type Job = {
  /** 系统提示词和用户消息模板，在 prompts/ 里。 */
  system: string;
  user: string;
  values: Record<string, string>;
  tools: string;
  /** 加载 pstack。 */
  skills?: boolean;
};

/** 在沙箱里运行一次 Pi。 */
export function runPi({ system, user, values, tools, skills }: Job, sandbox: Sandbox) {
  const path = join(home, "prompts", user);
  const prompt = fillTemplate(readText(path), /\{\{([^{}]+)\}\}/g, values, path);
  const agent = realpathSync(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"));
  return run(
    [
      "pi", "--mode", "json", "--no-session",
      "--no-extensions", "--no-skills", ...(skills ? ["--skill", join(home, "skills/pstack")] : []),
      "--no-context-files", "--no-prompt-templates", "--no-mcp", "--offline", "--no-approve",
      "--models", "", "--model", readModel(modelPath),
      "--system-prompt", readText(join(home, "prompts", system)).trim(),
      "--tools", tools,
      "--", prompt.trim(),
    ],
    {
      ...sandbox,
      // Pi 刷新登录要写 auth.json。两个 .lock 是它读写登录和设置时建的目录。
      writable: [
        ...(sandbox.writable ?? []),
        ...["auth.json", "auth.json.lock", "settings.json.lock"].map((file) => join(agent, file)),
      ],
    },
  );
}

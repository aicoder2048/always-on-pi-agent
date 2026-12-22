import { randomUUID } from "node:crypto";
import { renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { content, modelPattern, readModel, readText } from "../core/config.ts";

const providers = ["deepseek", "openai-codex"];

function selectModel(path: string, provider: string) {
  if (!providers.includes(provider)) throw new Error("服务商只能是 deepseek 或 openai-codex。");
  const lines = readText(path).split("\n");
  const presets = new Map<string, { index: number; model: string; marker: string }>();
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^\s*(#\s*)/)?.[1] ?? "";
    const model = content(line.trimStart().slice(marker.length));
    if (!model || (marker && !providers.some((name) => model.startsWith(name + "/")))) continue;
    const name = modelPattern.exec(model)?.[1];
    if (!name || !providers.includes(name) || presets.has(name)) {
      throw new Error(`${path} 第 ${index + 1} 行：模型配置无效或重复，请检查服务商、模型名和思考级别。`);
    }
    presets.set(name, { index, model, marker });
  }
  const target = presets.get(provider);
  const active = [...presets.values()].filter((preset) => !preset.marker);
  if (!target || presets.size !== providers.length || active.length !== 1) {
    throw new Error(`${path} 需要 deepseek 和 openai-codex 各一行，请只注释其中一行。`);
  }
  if (target.marker) {
    const current = active[0].index;
    lines[current] = lines[current].replace(/^(\s*)/, "$1" + target.marker);
    lines[target.index] = lines[target.index].replace(/^(\s*)#\s*/, "$1");
    const tmp = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, lines.join("\n"), { mode: statSync(path).mode, flag: "wx" });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  return target.model;
}

try {
  const [role, provider, ...extra] = process.argv.slice(2);
  if ((role !== "main-agent" && role !== "worker-subagent") || extra.length) {
    throw new Error("用法 just main-model 或 just worker-model，可选服务商 deepseek 或 openai-codex。");
  }
  console.log(
    provider
      ? selectModel(
          role === "main-agent" ? "core/models/main-agent.md" : "apps/words/models/worker-subagent.md",
          provider,
        )
      : readModel(role),
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}

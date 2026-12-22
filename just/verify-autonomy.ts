import { clean } from "../channels/tui/cards.ts";
import { agentName, readModel } from "../core/config.ts";
import { runPlanner } from "../apps/words/worker-runner.ts";
import { caseNames, loadCases } from "../apps/words/tests/fixtures/autonomy-cases.ts";
import { offlinePlanner, verifyAutonomy } from "../apps/words/tests/fixtures/autonomy.ts";

async function main() {
  const [mode, selector, ...extra] = process.argv.slice(2);
  if ((mode !== "autonomy" && mode !== "autonomy-offline") || extra.length)
    throw new Error(
      "用法  just verify-v2 [autonomy | autonomy-offline] [案例名 | list | random | all | holdout]",
    );
  if (selector === "list") {
    console.log("开发集 · " + caseNames().join("、"));
    console.log("默认 launch · random 随机一题 · all 全部开发题");
    console.log("留出集 · holdout 单独运行整组 · holdout/<案例名> 指定一题");
    return;
  }

  const cases = loadCases(selector);
  const model = mode === "autonomy" ? readModel("main-agent") : undefined;
  const path = process.env.PATH;
  console.log(`${agentName}能否从反馈中发现出题问题，重启后按授权验证一次？`);
  console.log(
    model
      ? `主模型 ${model} · ${cases.length} 个案例，最多规划 ${cases.length * 2} 次，使用模型额度。出题、作答、批改和时间推进均由本地模拟。`
      : "离线演练 · 规划采用预设回答，只检查宿主流程。",
  );

  const failed: string[] = [];
  for (const example of cases) {
    console.log(`\n案例 · ${example.id}`);
    let unavailable = false;
    try {
      await verifyAutonomy(
        example,
        async (prompt, document, options) => {
          if (!model) return offlinePlanner(example, prompt);
          if (process.env.PATH !== path) throw new Error("规划进程未使用原来的 Pi 路径。");
          try {
            return await runPlanner(prompt, model, document, options);
          } catch (error) {
            unavailable = true;
            throw error;
          }
        },
        (message) => console.log(clean(message)),
      );
      console.log(
        model
          ? "通过 · 本次主模型区分了两条反馈。暂停时只做普通复习，恢复后按计划去提示一次。"
          : "离线演练通过 · 用 just verify-v2 autonomy 检验主模型的实际判断。",
      );
    } catch (error) {
      failed.push(example.id);
      console.error(
        unavailable
          ? "未完成 · 主模型调用失败。请检查 Pi 登录、网络和 just main-model。可用 just verify-v2 autonomy-offline 离线演练。"
          : "未通过 · " + clean(error instanceof Error ? error.message : String(error)),
      );
    }
  }
  if (cases.length > 1)
    console.log(
      `\n${model ? "验收" : "离线演练"}通过 ${cases.length - failed.length}/${cases.length}` +
        (failed.length ? ` · 未通过或未完成 ${failed.join("、")}` : ""),
    );
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => {
  console.error(clean(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});

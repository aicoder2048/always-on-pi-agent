import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clean } from "../channels/tui/cards.ts";
import { callHistory } from "../runtime/calls.ts";
import { readModel } from "../core/config.ts";
import { openDb } from "../runtime/db.ts";
import { installGoals } from "../core/goals.ts";
import { createNews } from "../apps/news/engine.ts";
import { caseNames, verifyExploration } from "../apps/news/tests/fixtures/exploration.ts";

function checks(files: string[]) {
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      ...files.map(
        (f) => (["news-host", "news-coexist"].includes(f) ? "tests/" : "apps/news/tests/") + f + ".test.ts",
      ),
    ],
    {
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("离线检查未通过。");
}

async function live() {
  if ((process.env.AOA_NEWS_SOURCE ?? "hn") !== "hn")
    throw new Error("live 仅允许 Hacker News。请用 AOA_NEWS_SOURCE=hn just verify-v21 live。");
  process.env.AOA_NEWS_SOURCE = "hn";
  console.log(
    "真实联网 · 向 Hacker News Algolia 发送 robot 一次，仅读取近 30 天公开条目。最多调用一次主模型 " +
      readModel("main-agent") +
      "，发送主题和检索结果。",
  );
  const root = mkdtempSync(join(tmpdir(), "aoa-live-"));
  const db = openDb(join(root, "memory.db"));
  try {
    installGoals(db, "verification");
    const news = createNews(db, "v21-classroom");
    try {
      const receipt = news.command("news", "topic robot");
      console.log(receipt);
      if (!db.prepare("SELECT 1 FROM news_runs").get())
        throw new Error("没有发出检索，请检查上面的配置提示。");
      news.poll();
      await news.idle();
      console.log(clean(callHistory(db, "1")));
      console.log(news.command("news", "show 1"));
      const run = db.prepare("SELECT outcome FROM news_runs WHERE job_id=1").get()!;
      if (!["report", "quiet"].includes(String(run.outcome))) throw new Error("联网检查未完成。");
      const delivered = db.prepare("SELECT count(*) n FROM outbox WHERE kind='news'").get()!.n;
      assert.equal(delivered, run.outcome === "report" ? 1 : 0);
      assert.equal(
        db.prepare("SELECT count(*) n FROM news_steps WHERE stage='search' AND state='done'").get()!.n,
        1,
      );
      assert.ok(Number(db.prepare("SELECT count(*) n FROM model_calls").get()!.n) <= 1);
      console.log(`完成 · 一次委托，未占用定时授权，投递 ${delivered} 条。`);
    } finally {
      await news.close();
    }
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const [target = "all", selector, ...extra] = process.argv.slice(2);
  const exploration = target === "exploration" || target === "exploration-offline";
  if (
    extra.length ||
    (!exploration && selector) ||
    (!exploration && !["all", "coexist", "live"].includes(target))
  )
    throw new Error(
      "用法 just verify-v21 [coexist | exploration-offline | exploration | live] [案例名 | list | holdout]",
    );
  if (target === "live") return live();
  if (target === "coexist" || target === "all") {
    console.log("并发验收 · 模拟模型和检索，真实宿主、会话和 SQLite。");
    checks(["news-coexist", "news-host"]);
    if (target === "coexist") return;
  }
  if (selector === "list") {
    console.log("开发集 · " + caseNames().join("、") + "\n留出集 · holdout 或 holdout/<案例名>");
    return;
  }
  const real = target === "exploration";
  const ids =
    selector === "holdout" ? caseNames(true) : selector === "all" ? caseNames() : [selector ?? "robot"];
  if (!ids.length) throw new Error("没有可用案例。");
  if (real)
    console.log(
      `真实主模型 ${readModel("main-agent")} · 只发送虚构兴趣、目标和当轮公开材料及前次判断，最多 ${14 * ids.length} 次调用，不访问新闻站点。`,
    );
  else console.log("离线探索 · 预设选择、虚构材料和演示时钟，模型与网络调用均为零。");
  for (const id of ids) await verifyExploration(id, real ? "real" : "script", (s) => console.log(clean(s)));
  if (!real) checks(["news-state", "news-provider", "news-exploration"]);
}

main().catch((error) => {
  console.error("未通过 · " + clean(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});

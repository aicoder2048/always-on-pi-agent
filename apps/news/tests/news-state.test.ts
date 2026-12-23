import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { openDb } from "../../../runtime/db.ts";
import { addGrant, installGoals, goalsCommand } from "../../../core/goals.ts";
import {
  active,
  failNews,
  beginStage,
  claimNews,
  installNews,
  newsCommand,
  saveStage,
  schedule,
} from "../database/state.ts";
import type { Source } from "../types.ts";

const source: Source = {
  id: "S1",
  title: "抓取演示",
  url: "https://example.org/demo",
  origin: "https://example.org",
  published: null,
  excerpt: "固定光照",
  fingerprint: "demo",
  fetched: 0,
};
const pick = {
  kind: "new",
  question: "光照变化能否抓准？",
  why: "仅固定光照",
  leads: ["S1"],
  needed: "分组数据",
} as const;
const report = { kind: "report" as const, summary: "尚不明确", changes: "只有演示", sources: ["S1"] };
async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 1, 1, 8).getTime() });
  const db = openDb(":memory:");
  t.after(() => db.close());
  installGoals(db, "bird");
  installNews(db);
  let requests = 0;
  const command = (args: string, id = String(++requests)) => newsCommand(db, "news", args, id, "example.org");
  const interest = (args: string) => newsCommand(db, "interest", args, "", "example.org");
  const goal = (args: string) => goalsCommand(db, args);
  await goal("new 技术进展");
  interest("add 机器人");
  interest("add 航天");
  const advance = (hours = 24) => {
    t.mock.timers.tick(hours * 3600000);
    schedule(db);
  };
  return { db, command, interest, goal, advance };
}
test("手动选题独立轮换，编号、原题和重放不推进", async (t) => {
  const { db, command, interest } = await setup(t);
  assert.match(command(""), /#1/);
  const receipt = command("2", "replay");
  assert.equal(command("2", "replay"), receipt);
  command("topic grant");
  command("");
  assert.deepEqual(
    db
      .prepare("SELECT topic FROM news_runs ORDER BY job_id")
      .all()
      .map((r) => r.topic),
    ["机器人", "航天", "grant", "航天"],
  );
  interest("pause 2");
  assert.match(command("2"), /暂停/);
  assert.match(command("grant typo"), /用法/);
});
test("到期后只取最新一次，重启不重复预留，暂停后旧尝试不可提交", async (t) => {
  const { db, goal, command, advance } = await setup(t);
  command("grant G1 7 3 1,2");
  advance(49);
  schedule(db);
  const r = claimNews(db)!;
  assert.equal(r.topic, "机器人");
  assert.ok(beginStage(db, r, "search"));
  saveStage(db, r, "search", [source]);
  installNews(db);
  const resumed = claimNews(db)!;
  assert.equal(resumed.next, "pick");
  assert.ok(!active(db, r));
  assert.equal(resumed.sources[0].id, "S1");
  assert.equal(db.prepare("SELECT used FROM news_grants").get()?.used, 1);
  assert.ok(beginStage(db, resumed, "pick"));
  await goal("pause G1");
  advance();
  await goal("resume G1");
  saveStage(db, resumed, "pick", { ...pick, leads: ["S1"] });
  assert.equal(claimNews(db), undefined);
  advance();
  assert.equal(claimNews(db)?.topic, "航天");
});
test("未完成的请求须核对，只冻结对应授权，不补发、不退回", async (t) => {
  const { db, goal, command, advance } = await setup(t);
  command("grant G1 7 2 1");
  await goal("new 另一方向");
  command("grant G2 7 1 2");
  advance(1);
  const r = claimNews(db)!;
  assert.ok(beginStage(db, r, "search"));
  assert.ok(!beginStage(db, r, "search"));
  installNews(db);
  installNews(db);
  assert.match(command("status"), /待核对|结果未知/);
  assert.equal(claimNews(db)?.grant, 2);
  advance();
  assert.equal(claimNews(db), undefined);
  assert.match(command("resolve 1 confirm"), /已核对/);
  assert.equal(claimNews(db), undefined);
  advance();
  assert.equal(claimNews(db)?.grant, 1);
  assert.equal(db.prepare("SELECT used FROM news_grants WHERE id=1").get()?.used, 2);
  assert.equal(db.prepare("SELECT state FROM news_steps WHERE job_id=1").get()?.state, "unknown");
  assert.equal(db.prepare("SELECT count(*) n FROM news_runs WHERE grant_id=1").get()?.n, 2);
});

test("选题后恢复保留原选择，报告回查和重访静默不重复投递", async (t) => {
  const { db, command, advance } = await setup(t);
  command("grant G1 7 4 1");
  advance(1);
  let r = claimNews(db)!;
  assert.ok(beginStage(db, r, "search"));
  saveStage(db, r, "search", [source]);
  assert.ok(beginStage(db, r, "pick"));
  saveStage(db, r, "pick", { ...pick, leads: ["S1"] });
  installNews(db);
  r = claimNews(db)!;
  assert.equal(r.next, "check");
  assert.equal(r.question, undefined);
  assert.deepEqual(r.pick, pick);
  assert.ok(beginStage(db, r, "check"));
  saveStage(db, r, "check", []);
  assert.ok(beginStage(db, r, "write"));
  const followUp = {
    question: pick.question,
    needed: pick.needed,
    earliest: new Date(Date.now() + 2 * 86400000).toISOString(),
  };
  saveStage(db, r, "write", { ...report, followUp });
  saveStage(db, r, "write", { ...report, followUp });
  assert.match(command("show 1"), /分组数据.*日期未知/s);
  assert.equal(db.prepare("SELECT count(*) n FROM news_questions").get()?.n, 1);
  advance();
  assert.equal(claimNews(db), undefined);
  advance();
  r = claimNews(db)!;
  assert.equal(r.question?.id, 1);
  assert.equal(r.question?.conclusion, report.summary);
  assert.equal(r.previous[0].fingerprint, source.fingerprint);
  assert.ok(beginStage(db, r, "search"));
  saveStage(db, r, "search", []);
  saveStage(db, r, "pick", { kind: "quiet", reason: "没有新材料" });
  assert.equal(r.next, undefined);
  assert.match(command("show 2"), /没有新材料/);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox").get()?.n, 1);
  advance();
  r = claimNews(db)!;
  assert.equal(r.question?.id, 1);
  assert.ok(beginStage(db, r, "search"));
  saveStage(db, r, "search", [{ ...source, excerpt: "弱光测试", fingerprint: "test" }]);
  assert.ok(beginStage(db, r, "pick"));
  saveStage(db, r, "pick", { kind: "revisit", questionId: 1, why: "新测试", leads: ["S1"] });
  assert.ok(beginStage(db, r, "check"));
  saveStage(db, r, "check", []);
  assert.ok(beginStage(db, r, "write"));
  saveStage(db, r, "write", {
    ...report,
    summary: "弱光下降",
    changes: "分组结果已发布",
    followUp: { ...followUp, question: "低温呢？", needed: "低温数据" },
  });
  assert.match(command("show 3"), /上份报告 · 任务 #1.*此前判断.*尚不明确.*分组结果已发布/s);
  assert.equal(db.prepare("SELECT previous FROM news_reports WHERE job_id=3").get()?.previous, 1);
  assert.equal(db.prepare("SELECT state FROM news_questions WHERE id=1").get()?.state, "resolved");
  assert.equal(db.prepare("SELECT parent FROM news_questions WHERE id=2").get()?.parent, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE status='unread'").get()?.n, 2);
});

test("暂停、撤回、取消目标均拦截迟到报告，其他应用的撤权不影响 News", async (t) => {
  const { db, command, goal, interest, advance } = await setup(t);
  addGrant(db, { goal: 1, app: "garden", action: "water", scope: "balcony", expires: Date.now() * 2, calls: 1 });
  assert.match(command("grant G1 7 2 1"), /授权 N1/);
  assert.match(await goal("G1"), /Garden.*News 授权 N1/s);
  advance(1);
  const r = claimNews(db)!;
  assert.ok(beginStage(db, r, "search"));
  saveStage(db, r, "search", [source]);
  assert.ok(beginStage(db, r, "pick"));
  saveStage(db, r, "pick", { ...pick, leads: ["S1"] });
  assert.ok(beginStage(db, r, "check"));
  saveStage(db, r, "check", []);
  assert.ok(beginStage(db, r, "write"));
  await goal("revoke G1 garden");
  assert.ok(active(db, r));
  interest("pause 1");
  interest("resume 1");
  assert.ok(!active(db, r));
  saveStage(db, r, "write", report);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox").get()?.n, 0);
  command("revoke G1");
  assert.equal(db.prepare("SELECT state FROM news_questions").get()?.state, "stopped");
  command("grant G1 7 3 1");
  advance();
  const fresh = claimNews(db)!;
  assert.ok(!fresh.question);
  await goal("cancel G1 confirm");
  assert.ok(!active(db, fresh));
  assert.ok(!beginStage(db, fresh, "search"));
  advance();
  assert.equal(claimNews(db), undefined);
});

test("一次委托不影响定时，变更数据源、过期或停用时没有外发", async (t) => {
  const { db, command, interest, advance } = await setup(t);
  command("grant G1 1 2 1,2");
  assert.match(command("grant G1 1 2 1"), /已有/);
  assert.match(command("topic 2026"), /#1/);
  const manual = claimNews(db)!;
  assert.ok(manual.direct);
  assert.ok(beginStage(db, manual, "search"));
  saveStage(db, manual, "search", [source]);
  assert.equal(manual.next, "write");
  assert.ok(beginStage(db, manual, "write"));
  saveStage(db, manual, "write", {
    ...report,
    followUp: { question: "演示可靠吗？", needed: "细节", earliest: new Date(Date.now()).toISOString() },
  });
  assert.equal(db.prepare("SELECT state FROM news_questions").get()?.state, "suggested");
  interest("pause 1");
  advance(1);
  const r = claimNews(db)!;
  assert.equal(r.topic, "航天");
  t.mock.timers.tick(23 * 3600000);
  assert.ok(!beginStage(db, r, "search"));
  schedule(db);
  assert.match(command("status"), /已过期/);
  command("grant G1 7 2 2");
  t.mock.timers.tick(3600000);
  schedule(db, "another source");
  assert.equal(claimNews(db), undefined);
  assert.match(command("status"), /数据源已变更/);
  command("2");
  assert.equal(claimNews(db, "other"), undefined);
  assert.match(newsCommand(db, "news", "2", "blocked", "example.org", "未配置"), /未配置/);
  assert.equal(claimNews(db), undefined);
});

test("手动停止和重复完成仅改变自己的委托，导出始终用已提交正文", async (t) => {
  const { db, command } = await setup(t);
  const before = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "news-export-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(before);
    rmSync(dir, { recursive: true, force: true });
  });
  command("机器人");
  command("新闻");
  const r = claimNews(db)!;
  assert.ok(beginStage(db, r, "search"));
  command("stop 1");
  saveStage(db, r, "search", [source]);
  assert.equal(db.prepare("SELECT count(*) n FROM news_sources").get()?.n, 0);
  const next = claimNews(db)!;
  assert.ok(beginStage(db, next, "search"));
  saveStage(db, next, "search", [source]);
  assert.ok(beginStage(db, next, "write"));
  assert.throws(() => saveStage(db, next, "write", { ...report, sources: ["fake"] }), /来源/);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox").get()?.n, 0);
  saveStage(db, next, "write", report);
  assert.match(command("stop 2"), /没有/);
  writeFileSync("context", "blocked");
  assert.throws(() => command("export 2"));
  rmSync("context");
  const path = command("export 2");
  assert.equal(path, "context/apps/news/reports/1.md");
  assert.match(readFileSync(path, "utf8"), /尚不明确.*固定光照/s);
  assert.equal(command("export 2"), path);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE status='unread'").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM news_steps WHERE job_id=2").get()?.n, 2);
});

test("静默保留候选，未变的证据条件不能换个标题另起问题", async (t) => {
  const { db, command, advance } = await setup(t);
  command("grant G1 7 2 1");
  advance(1);
  const r = claimNews(db)!;
  assert.ok(beginStage(db, r, "search"));
  saveStage(db, r, "search", [source]);
  assert.ok(beginStage(db, r, "pick"));
  saveStage(db, r, "pick", { ...pick, leads: ["S1"] });
  saveStage(db, r, "check", { kind: "quiet", reason: "仍缺分组数据" });
  assert.match(command("status"), /Q1.*等待 分组数据/s);
  advance();
  const follow = claimNews(db)!;
  assert.ok(beginStage(db, follow, "search"));
  saveStage(db, follow, "search", [source]);
  assert.ok(beginStage(db, follow, "pick"));
  assert.throws(
    () => saveStage(db, follow, "pick", { ...pick, leads: ["S1"], question: "暗处行不行？" }),
    /重访/,
  );
  failNews(db, follow, "改写旧问题");
  assert.match(command("show 2"), /failed.*pick.*改写旧问题/s);
  assert.equal(db.prepare("SELECT count(*) n FROM news_questions").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox").get()?.n, 0);
});

test("帮助和错误管理命令不消耗委托，主题转义和编号轮换互相独立", async (t) => {
  const { db, command, interest } = await setup(t);
  for (const args of [
    "help",
    "help bad",
    "grant",
    "show -3",
    "stop",
    "status more",
    "resolve 1",
    "topic",
    "revoke 7",
  ]) {
    assert.match(command(args), /用法/);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM inbox").get()?.n, 0);
  assert.match(command("topic help"), /任务 #1 · help/);
  assert.match(command("topic 2026"), /任务 #2 · 2026/);
  assert.match(command("1"), /任务 #3 · 机器人/);
  assert.match(command(""), /任务 #4 · 机器人/);
  interest("pause 2");
  assert.match(command(""), /任务 #5 · 机器人/);
});

test("定时范围固定，轮换跳过暂停项，重启不补发耗尽的轮次", async (t) => {
  const { db, command, interest, advance } = await setup(t);
  command("grant G1 7 3 1,2");
  interest("add 新兴趣");
  command("2");
  command("stop 1");
  interest("pause 1");
  for (const [i, topic] of ["航天", "机器人", "航天"].entries()) {
    advance(i === 0 ? 1 : 24);
    const r = claimNews(db)!;
    assert.equal(r.topic, topic);
    assert.ok(beginStage(db, r, "search"));
    saveStage(db, r, "search", []);
    saveStage(db, r, "pick", { kind: "quiet", reason: "没有材料" });
    if (i === 0) interest("resume 1");
    installNews(db);
  }
  advance();
  assert.equal(claimNews(db), undefined);
  assert.equal(db.prepare("SELECT used FROM news_grants").get()!.used, 3);
});

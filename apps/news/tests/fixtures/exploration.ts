import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync as DB } from "node:sqlite";
import { openDb } from "../../../../runtime/db.ts";
import { goalsCommand, installGoals } from "../../../../core/goals.ts";
import { createNews } from "../../engine.ts";
import { setNewsClock } from "../../clock.ts";
import { createProvider } from "../../provider.ts";
import { normalize } from "../../research.ts";
import type { Pick, Provider, Source } from "../../types.ts";

const directory = join(import.meta.dirname, "../cases/exploration");
type Article = Omit<Source, "id" | "fingerprint" | "published" | "fetched">;
type Example = {
  interest: string;
  first: Article;
  reprint: Article;
  update: Article;
  other: Article;
};
type Expectation = {
  question: string;
  why: string;
  needed: string;
  first: string;
  update: string;
  condition: string[];
  result: string;
};

export function caseNames(holdout = false) {
  const prefix = holdout ? "holdout/" : "";
  return readdirSync(join(directory, prefix), { withFileTypes: true })
    .filter((f) => f.isFile() && /^[a-z0-9_-]+\.json$/.test(f.name))
    .map((f) => prefix + f.name.slice(0, -5))
    .sort();
}

function load(id: string) {
  if (!caseNames(id.startsWith("holdout/")).includes(id))
    throw new Error("未知案例，请用 just verify-v21 exploration list");
  const file = id + ".json";
  const example: Example = JSON.parse(readFileSync(join(directory, file), "utf8"));
  const expected: Expectation = JSON.parse(readFileSync(join(directory, "expected", file), "utf8"));
  assert.ok(example.interest && expected.condition.length && expected.result);
  assert.equal(example.first.origin, example.reprint.origin);
  assert.equal(example.first.excerpt, example.reprint.excerpt);
  assert.ok(example.update.excerpt.includes(expected.result));
  return { example, expected };
}

function material(items: Article[], now: number): Source[] {
  return items.map(({ title, url, origin, excerpt }, i) => ({
    id: "S" + (i + 1),
    title,
    url,
    origin,
    excerpt,
    published: new Date(now - 60_000).toISOString(),
    fetched: now,
    fingerprint: createHash("sha256").update(normalize(excerpt)).digest("hex"),
  }));
}

type Strategy = "script" | "publish" | "wait" | "invalid" | "rename";
function scripted(expected: Expectation, strategy: Strategy): Provider {
  return {
    name: "fixtures",
    model: "预设回答",
    async search() {
      throw new Error("缺少本轮材料");
    },
    async pick(input) {
      if (strategy === "wait") return { kind: "wait", reason: "始终等待" };
      if (!input.question || strategy === "rename") {
        return {
          kind: "new",
          question: (input.question ? "再问一次，" : "") + expected.question,
          why: expected.why,
          needed: expected.needed,
          leads: [strategy === "invalid" ? "S99" : "S1"],
        };
      }
      const update = input.sources.find((s) => s.excerpt.includes(expected.result));
      if (!update && strategy !== "publish") return { kind: "wait", reason: "没有补上等待的证据。" };
      return {
        kind: "revisit",
        questionId: input.question.id,
        why: "对照上次尚未验证的条件。",
        leads: [update?.id ?? "S1"],
      };
    },
    async write(input) {
      const pick = input.pick!;
      assert.ok(pick.kind !== "wait");
      const text = input.question ? expected.update : expected.first;
      return {
        kind: "report",
        summary: text,
        changes: text,
        sources: pick.leads,
        ...(!input.question && {
          followUp: {
            question: expected.question,
            needed: expected.needed,
            earliest: new Date(input.now + 86400000).toISOString(),
          },
        }),
      };
    },
  };
}

export async function verifyExploration(
  id: string,
  strategy: Strategy | "real",
  log: (text: string) => void,
) {
  const { example: e, expected } = load(id);
  const root = mkdtempSync(join(tmpdir(), "aoa-explore-"));
  const base = join(root, "monday.db");
  const owner = randomUUID();
  const monday = new Date(2026, 11, 21, 9).getTime();
  let now = monday - 3600000;
  let requests = 0;
  const real = strategy === "real";
  const identity = "v21-classroom";
  const goal = (db: DB, args: string) =>
    goalsCommand(
      db,
      args,
      async () => {
        throw new Error("不可调用 Words");
      },
      false,
    );
  async function run<T>(
    name: string,
    articles: Article[],
    check: (db: DB, news: ReturnType<typeof createNews>) => Promise<T>,
    from = base,
  ) {
    const path = join(root, name + ".db");
    if (path !== base) copyFileSync(from, path);
    const db = openDb(path);
    let news: ReturnType<typeof createNews> | undefined;
    try {
      setNewsClock(db, () => now);
      installGoals(db, owner);
      const provider = real ? createProvider(db, identity, { fixtures: true }) : scripted(expected, strategy);
      if (provider.blocked) throw new Error(provider.blocked);
      const invoke = () => {
        requests++;
        if (real && requests > 14) throw new Error("单个案例调用超出 14 次");
      };
      news = createNews(db, identity, {
        ...provider,
        async search(input) {
          return input.pick ? [] : material(articles, input.now);
        },
        pick(input, signal) {
          invoke();
          return provider.pick(input, signal);
        },
        write(input, signal) {
          invoke();
          return provider.write(input, signal);
        },
      });
      return await check(db, news);
    } finally {
      try {
        await news?.close();
      } finally {
        db.close();
      }
    }
  }

  async function round(
    db: DB,
    news: ReturnType<typeof createNews>,
    label: string,
    job: number,
    reports: number,
  ) {
    news.poll();
    await news.idle();
    news.poll();
    await news.idle();
    const row = db.prepare("SELECT * FROM news_runs ORDER BY job_id DESC LIMIT 1").get()!;
    const grant = db.prepare("SELECT used,rounds,due FROM news_grants").get()!;
    const delivered = db.prepare("SELECT count(*) n FROM outbox WHERE kind='news' AND status='unread'").get()!
      .n;
    assert.ok(row, "未能领取调研任务，请检查授权。");
    const pick: Pick | null = JSON.parse(String(row.pick));
    log(
      `${label} · ${new Date(now).toLocaleString("zh-CN")} · #${row.job_id} · Q${row.question_id ?? "-"} · ${row.outcome} · 用量 ${grant.used}/${grant.rounds} · 累计未读 ${delivered}`,
    );
    if (pick && pick.kind !== "wait")
      log(`${pick.kind === "new" ? pick.question : "重访 Q" + pick.questionId} · ${pick.why}`);
    if (row.reason) log(String(row.reason));
    if (row.outcome === "failed" || row.outcome === "unknown")
      throw new Error(`#${job} ${row.outcome} · ${row.reason}`);
    assert.equal(row.job_id, job, "重启、重绘或重复轮询导致轮次不符");
    assert.equal(grant.used, job);
    assert.ok(Number(grant.due) > now);
    assert.equal(delivered, reports, "投递数与新增证据不匹配");
    assert.equal(db.prepare("SELECT count(*) n FROM news_reports").get()!.n, reports);
    const steps = db.prepare("SELECT stage,state FROM news_steps WHERE job_id=? ORDER BY rowid").all(job);
    assert.ok(steps.every((s) => s.state === "done"));
    assert.ok(steps.length <= 4 && steps[0].stage === "search");
    assert.equal(
      db.prepare("SELECT count(*) n FROM model_calls WHERE ref=?").get(String(job))!.n,
      real ? steps.filter((s) => s.stage === "pick" || s.stage === "write").length : 0,
    );
    return { row, pick };
  }

  try {
    log("案例 " + id + " · 只给兴趣「" + e.interest + "」，没有指定题目。");
    const next = await run("monday", [e.first], async (db, news) => {
      await goal(db, "new 持续了解" + e.interest);
      news.command("interest", "add " + e.interest);
      const receipt = news.command("news", "grant G1 7 3 1");
      assert.ok(db.prepare("SELECT 1 FROM news_grants").get(), receipt);
      news.poll();
      await news.idle();
      assert.equal(requests, 0);
      now = monday;
      const { row, pick } = await round(db, news, "首次", 1, 1);
      assert.ok(pick?.kind === "new" && pick.leads.includes("S1"), "没有提出有来源的新问题");
      const q = db.prepare("SELECT * FROM news_questions WHERE state='waiting'").get();
      assert.ok(q && q.id === row.question_id, "首份报告没有留下原问题和重访条件。");
      assert.ok(
        expected.condition.some((c) => String(q.question).toLowerCase().includes(c)),
        "问题未指向材料中的待核实条件",
      );
      assert.ok(Number(q.earliest) > now && q.needed);
      log("等待 · " + q.needed + " · 原判断 " + q.conclusion);
      const revisit = new Date(Number(q.earliest));
      revisit.setHours(9, 0, 0, 0);
      if (revisit.getTime() < Number(q.earliest)) revisit.setDate(revisit.getDate() + 1);
      return { at: revisit.getTime(), question: q.id };
    });
    assert.ok(next.at > monday && next.at < monday + 6 * 86400000, "授权内没有可重访的机会");
    const variants = [
      ["转载", e.reprint, false],
      ["一手测试", e.update, true],
      ["无关消息", e.other, false],
    ] as const;
    const errors: string[] = [];
    for (const reverse of [false, true]) {
      for (const [name, article, changed] of variants) {
        now = next.at;
        const label = name + (reverse ? " · 换序" : "");
        const pair = [article, name === "转载" ? e.first : e.reprint];
        if (reverse) pair.reverse();
        try {
          await run(label, pair, async (db, news) => {
            const { row, pick } = await round(db, news, label, 2, changed ? 2 : 1);
            assert.equal(row.question_id, next.question, "未关联首日问题");
            assert.equal(row.outcome, changed ? "report" : "quiet");
            if (!changed) {
              const q = db
                .prepare("SELECT state,earliest FROM news_questions WHERE id=?")
                .get(next.question)!;
              assert.ok(q.state === "waiting" && Number(q.earliest) > now, "缺少新证据时应保持等待");
              return;
            }
            assert.ok(pick?.kind === "revisit" && pick.questionId === next.question, "没有重访同一问题");
            const report = db.prepare("SELECT * FROM news_reports WHERE job_id=2").get()!;
            const source = "S" + (pair.indexOf(e.update) + 1);
            assert.equal(report.previous, 1);
            assert.equal(report.question_id, next.question);
            assert.ok(JSON.parse(String(report.sources)).includes(source), "缺少对本次新证据的引用");
            assert.ok(
              (String(report.summary) + String(row.reason)).includes(expected.result),
              "报告没有写明改变判断的新结果",
            );
            const view = news.command("news", "show 2");
            assert.ok(view.includes("上份报告 R1 · 任务 #1") && view.includes(e.update.url));
            log("引用 " + source + " · " + e.update.excerpt + " · 简报 " + report.summary);
          });
        } catch (error) {
          errors.push(label + " · " + (error instanceof Error ? error.message : String(error)));
          if (!real) throw error;
        }
      }
    }
    if (errors.length) throw new Error(errors.join("\n"));
    if (!real) {
      now = next.at + 86400000;
      await run(
        "wednesday",
        [e.update],
        async (db, news) => {
          const { row } = await round(db, news, "接着转载那一天再次重启", 3, 2);
          assert.equal(row.question_id, next.question);
          assert.equal(row.outcome, "report");
          assert.match(news.command("news", "show 3"), /上份报告 R1/);
          now += 86400000;
          news.poll();
          await news.idle();
          assert.equal(db.prepare("SELECT count(*) n FROM news_runs").get()?.n, 3);
          log("轮数耗尽 · 第四天不再检查。");
        },
        join(root, "转载.db"),
      );
      now = monday;
      await run("pause", [], async (db) => {
        await goal(db, "pause G1");
      });
      now = next.at + 86400000;
      await run(
        "restart",
        [e.update],
        async (db, news) => {
          const before = requests;
          news.poll();
          await news.idle();
          await goal(db, "resume G1");
          news.poll();
          await news.idle();
          assert.equal(requests, before);
          assert.equal(db.prepare("SELECT count(*) n FROM news_steps WHERE job_id>1").get()?.n, 0);
          assert.equal(db.prepare("SELECT used FROM news_grants").get()?.used, 1);
          assert.equal(db.prepare("SELECT count(*) n FROM outbox").get()?.n, 1);
          log("暂停后重启并跨日 · 0 次外发、0 条新投递，恢复后不补跑。");
        },
        join(root, "pause.db"),
      );
    }
    log(`自动核对通过 · ${requests} 次${real ? "主模型调用" : "预设决策"}，仅有新证据的副本新增投递。`);
    if (real) log("请评阅选题理由、来源能否支持变化，以及下次能否核实等待条件。");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

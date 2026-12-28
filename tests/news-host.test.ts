import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { enqueue } from "../runtime/db.ts";
import { mail } from "../apps/words/database/access.ts";
import { nextMail } from "./host-fixture.ts";
import { mountHost } from "../extensions/main.ts";
import { reviews } from "../apps/words/database/memory.ts";
import type { Provider } from "../apps/news/types.ts";
import { chatBlocker } from "../apps/words/smalltalk.ts";

const excerpt = "仓库机器人在固定光照下抓取十次，成功九次。";
const quiz = "1 | 中译英 | 苹果 | 水果\n2 | 中译英 | 步行 | 动词";

async function browserSession(app: string, url: URL) {
  const headers = { origin: url.origin, "content-type": "application/json", cookie: "" };
  const post = (path: string, body: unknown) =>
    fetch(new URL(path, url), {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const session = await post("session", { ticket: url.hash.slice(1) });
  assert.equal(session.status, 200);
  headers.cookie = session.headers.get("set-cookie")!.split(";")[0];
  const get = (path: string) => fetch(new URL(path, url), { headers });
  return {
    get,
    async state() {
      const response = await get("state");
      assert.equal(response.status, 200);
      return (await response.json()).state;
    },
    async act(action: string, objectId: string, args: object, requestId: string, status = 200) {
      const response = await post("action", { app, action, objectId, args, requestId });
      const result = await response.json();
      assert.equal(response.status, status, JSON.stringify(result));
      return result.message;
    },
  };
}

function classroom(t: TestContext, fail = false) {
  const cwd = process.cwd();
  const env = process.env;
  const dir = mkdtempSync(join(tmpdir(), "aoa-coexist-"));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requests: AbortSignal[] = [];
  const panels: string[] = [];
  const log: string[] = [];
  const editor = { text: "", fail: false };
  let writes = 0;
  let stop: (() => Promise<void>) | undefined;
  let db: DatabaseSync;
  t.after(async () => {
    release();
    await stop?.();
    db?.close();
    process.chdir(cwd);
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  for (const name of [
    "core/models",
    "core/prompts",
    "apps/words/models",
    "apps/words/prompts",
    "apps/words/skills",
    "apps/words/tools",
  ])
    cpSync(name, join(dir, name), { recursive: true });
  const script = resolve("apps/words/tests/fixtures/pi.mjs");
  writeFileSync(join(dir, "pi"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });
  process.chdir(dir);
  mkdirSync("context/apps/words", { recursive: true });
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 步行");
  process.env = {
    ...env,
    AOA_WEB: "on",
    AOA_IDENTITY: "create",
    AOA_UNIT: "day",
    AOA_WORDS: "on",
    AOA_NEWS: "on",
    PATH: dir,
    STUB_PI: "grade",
    AOA_DAILY_NEW: "2",
  };
  t.mock.timers.enable({ apis: ["setInterval"] });
  const provider: Provider = {
    name: "模拟检索",
    model: "mock/local",
    async search(_input, signal) {
      requests.push(signal);
      await gate;
      if (fail) throw new Error("模拟检索失败");
      const url = "https://example.org/robot";
      return [
        {
          id: "S1",
          title: "仓库机器人抓取测试",
          origin: url,
          url,
          published: new Date().toISOString(),
          fetched: Date.now(),
          excerpt,
          fingerprint: createHash("sha256").update(excerpt).digest("hex"),
        },
      ];
    },
    async pick() {
      throw new Error("指定题目不应选题");
    },
    async write(input) {
      assert.doesNotMatch(JSON.stringify(input), /apple|walk|苹果/);
      writes++;
      return {
        kind: "report",
        summary: excerpt,
        changes: "首次确认固定光照下的成功次数，弱光结果未知。",
        sources: ["S1"],
      };
    },
  };
  async function boot() {
    const hooks = new Map<string, (event: unknown, ctx?: unknown) => unknown>();
    const commands = new Map<string, { handler(args: string): Promise<void> }>();
    const pi = {
      on(name: string, run: (event: unknown) => unknown) {
        hooks.set(name, run);
      },
      registerCommand(name: string, cmd: { handler(args: string): Promise<void> }) {
        commands.set(name, cmd);
      },
      registerEntryRenderer() {},
      registerMessageRenderer() {},
      appendEntry(_: string, entry: unknown) {
        if (editor.fail) throw new Error("模拟显示失败");
        log.push(JSON.stringify(entry));
      },
      getThinkingLevel: () => "off",
    };
    let opened: URL | undefined;
    await mountHost(pi as unknown as ExtensionAPI, {
      doubles: { news: provider },
      async launch(url) {
        opened = new URL(url);
      },
    });
    const ui = {
      setWidget() {},
      setHeader() {},
      setFooter() {},
      setEditorComponent() {},
      onTerminalInput() {},
      getEditorText: () => editor.text,
      notify(text: string) {
        log.push(text);
      },
      async custom(view: Function) {
        if (editor.fail) throw new Error("模拟显示失败");
        const panel = view({ terminal: { rows: 32 } }, { bold: String }, {}, () => {});
        panels.push(panel.render(90).join("\n"));
        panel.handleInput("\x1b");
      },
    };
    const close = async () => {
      await hooks.get("session_shutdown")!({ reason: "quit" });
    };
    stop = close;
    await hooks.get("session_start")!(
      {},
      {
        ui,
        mode: "tui",
        isIdle: () => true,
        model: { provider: "mock", id: "local" },
        shutdown() {
          assert.fail(log.at(-1));
        },
      },
    );
    db ??= new DatabaseSync("context/memory.db");
    return {
      db,
      close,
      commands,
      async browser(app: string) {
        opened = undefined;
        await commands.get("aoa:" + app)!.handler("open");
        assert.ok(opened, log.at(-1));
        return browserSession(app, opened);
      },
      input: (text: string) => hooks.get("input")!({ text }),
      command: (name: string, args = "") => commands.get("aoa:" + name)!.handler(args),
    };
  }
  function exercise() {
    const id = enqueue(db, "words", { kind: "quiz", words: reviews(db), source: "timer" });
    db.prepare("UPDATE inbox SET status='done' WHERE id=?").run(id);
    mail(db, id, "quiz", quiz);
    return id;
  }
  return {
    boot,
    log,
    editor,
    panels,
    requests,
    exercise,
    written: () => writes,
    release,
    tick: (ms = 1000) => t.mock.timers.tick(ms),
  };
}

for (const outcome of ["交付", "失败", "停止", "撤权", "关停"]) {
  test(`News ${outcome} · 检索挂起期间 Words 先完成批改`, async (t) => {
    const c = classroom(t, outcome === "失败");
    const { db, input, command, close, browser } = await c.boot();
    const web = await browser("news");
    const practice = await browser("words");
    await command("bot", "thread new 聊天");
    const submitWord = async (answer: string) => {
      const { quiz } = await practice.state();
      await practice.act(
        "answer",
        String(quiz.id),
        { answer, revision: quiz.revision },
        quiz.id + "-" + quiz.revision,
      );
    };
    const count = (sql: string) => Number(db.prepare("SELECT count(*) n FROM " + sql).get()?.n);
    const identity = () => db.prepare("SELECT agent_id FROM agent_identity").get()!.agent_id;
    const owner = identity();
    const selected = () => db.prepare("SELECT selected_id FROM sm_selection").get()!.selected_id;
    const first = c.exercise();
    await command("alwayson", nextMail(db));
    await submitWord("apple");
    assert.equal(count("model_calls"), 0);
    assert.equal(c.requests.length, 0);
    if (outcome === "撤权") {
      await command("bot", "goal new 了解机器人");
      await web.act("interest-add", "new", { topic: "机器人" }, "interest");
      await command("bot", "goal grant G1 news 7 3 1");
      db.prepare("UPDATE news_grants SET due=?").run(Date.now() - 1);
    } else await web.act("research-topic", "new", { topic: "仓库机器人", source: "模拟检索" }, "once");
    c.tick();
    await t.waitFor(() => assert.equal(c.requests.length, 1, c.log.join("\n")));
    const job = db.prepare("SELECT id FROM inbox WHERE kind='news' AND status='running'").get()!.id;
    assert.equal(chatBlocker(db, "day", {}), undefined);
    await submitWord("walk");
    db.exec("UPDATE timers SET due=1 WHERE id='review'");
    c.tick(3000);
    await t.waitFor(() => assert.equal(count("inbox WHERE kind='grade' AND status='done'"), 1), {
      timeout: 10000,
    });
    c.tick();
    const grade = db.prepare("SELECT grade_id FROM coach_rounds WHERE quiz_id=?").get(first)!.grade_id;
    assert.equal((await practice.state()).feedback.length, 1);
    assert.equal(count("marks"), 2);
    assert.equal(count("progress"), 2);
    assert.equal(count("timers WHERE id='review' AND due>1"), 1);
    assert.equal(count("inbox WHERE kind='news' AND status='running'"), 1);
    const beats = Number(db.prepare("SELECT beats FROM heartbeat").get()!.beats);
    assert.ok(beats > 0);
    assert.equal(c.written(), 0);
    assert.equal(count("outbox WHERE kind='news'"), 0);
    if (outcome === "交付")
      console.log(
        `${new Date().toLocaleString("zh-CN")} · 模拟检索 #${job} 等待中，模拟批改 #${grade} 已送达，2 题各记一次分，定时器已推进，新增心跳 ${beats} 次。`,
      );

    const chat = selected();
    await command("alwayson", nextMail(db));
    assert.equal(count("outbox WHERE kind='feedback' AND status='read'"), 1);
    await command("bot", "thread " + chat);
    const next = c.exercise();
    const { available } = await practice.state();
    await practice.act("open-quiz", String(available.id), {}, "open-next");
    await submitWord("apple");
    c.editor.text = "wa";
    const foreground = () => ({
      selected: selected(),
      editor: c.editor.text,
      round: db.prepare("SELECT session_id,sheet FROM coach_rounds WHERE quiz_id=?").get(next)!,
      progress: db.prepare("SELECT * FROM progress ORDER BY word").all(),
      prompt: readFileSync("context/apps/words/last-prompt.md", "utf8"),
    });
    const before = foreground();
    assert.notEqual(before.round.session_id, before.selected);
    assert.equal(JSON.parse(String(before.round.sheet)).index, 1);
    if (outcome === "撤权") await command("bot", "goal revoke G1 news");
    if (outcome === "停止") await web.act("research-stop", String(job), {}, "stop");
    const closing = outcome === "关停" ? close() : undefined;
    if (["停止", "撤权", "关停"].includes(outcome)) assert.ok(c.requests[0].aborted);
    c.release();
    await closing;
    if (!closing) {
      await t.waitFor(() => assert.equal(count("inbox WHERE kind='news' AND status='running'"), 0));
      c.tick(2000);
    }
    assert.deepEqual(foreground(), before);
    assert.equal(c.requests.length, 1);
    const reports = () => count("news_reports");
    const unread = () => count("outbox WHERE kind='news' AND status='unread'");
    if (outcome !== "交付") {
      assert.equal(unread(), 0);
      assert.equal(reports(), 0);
      assert.equal(c.written(), 0);
      if (outcome === "失败") assert.equal(count("inbox WHERE kind='news' AND status='failed'"), 1);
      return;
    }
    assert.equal(reports(), 1);
    assert.equal(unread(), 1);
    assert.equal(c.written(), 1);
    assert.equal((await web.get("archive/index.html")).status, 200);
    assert.match(readFileSync("context/apps/news/reports/1.html", "utf8"), /抓取十次/);
    const output = db.prepare("SELECT job_id FROM outbox WHERE kind='news'").get()!.job_id;
    await command("alwayson", "outbox");
    assert.match(c.log.at(-1)!, new RegExp(`#${output}.*News`));
    assert.doesNotMatch(c.log.join(""), /抓取十次/);
    assert.equal(unread(), 1);
    assert.equal(chatBlocker(db, "day", {}), undefined);
    assert.deepEqual(foreground(), before);
    c.editor.text = "";
    await submitWord("walk");
    const answer = db.prepare("SELECT payload FROM inbox WHERE kind='grade' ORDER BY id DESC LIMIT 1").get()!;
    assert.equal(JSON.parse(String(answer.payload)).answer, "1. apple\n2. walk");
    c.tick();
    await t.waitFor(() => assert.equal(count("inbox WHERE kind='grade' AND status='done'"), 2), {
      timeout: 10000,
    });
    c.tick();
    await close();
    assert.equal(count("marks"), 4);
    assert.equal(count("coach_dispatches JOIN inbox ON job_id=inbox.id WHERE kind='news'"), 0);
    assert.equal(count("sm_events WHERE payload LIKE '%抓取十次%'"), 0);
    const again = await c.boot();
    assert.equal(identity(), owner);
    assert.equal(selected(), before.selected);
    assert.equal(unread(), 1);
    c.editor.fail = true;
    await again.command("alwayson", `outbox ${output}`);
    assert.equal(unread(), 1);
    c.editor.fail = false;
    c.editor.text = "重启后的草稿";
    await again.command("alwayson", `outbox ${output}`);
    assert.match(c.log.at(-1)!, /抓取十次/);
    assert.match(c.log.at(-1)!, /\/aoa:news open/);
    assert.equal(c.panels.length, 0);
    assert.equal(unread(), 0);
    assert.equal(selected(), before.selected);
    assert.equal(c.editor.text, "重启后的草稿");
    assert.equal(reports(), 1);
    assert.equal(count("outbox WHERE kind='news'"), 1);
    console.log(
      `放行后 · 会话 ${before.selected} 第 2 题继续收答，重启后打开任务 #${output}。一次委托未用定时授权，1 份报告、1 条投递。`,
    );
  });
}

test("News 独立启动，停用时不消费简报", async (t) => {
  const c = classroom(t);
  process.env.AOA_WORDS = "off";
  for (const path of [
    "context/apps/words/words.txt",
    "apps/words/models/worker-subagent.md",
    "apps/words/prompts/worker-subagent.system.md",
  ])
    rmSync(path);
  const { db, command, commands, close, browser } = await c.boot();
  assert.equal(commands.has("aoa:quiz"), false);
  assert.equal(commands.has("aoa:alwayson"), true);
  assert.equal(commands.has("aoa:interest"), false);
  assert.equal(commands.has("aoa:reports"), false);
  await command("news");
  assert.match(c.log.at(-1)!, /0 项调研中.*0 份未读.*0 份简报/);
  for (const arg of ["open 1", "1"]) {
    await command("news", arg);
    assert.match(c.log.at(-1)!, /没有任务 #1/);
  }
  // 内部命令不能当成主题拿去检索。
  for (const arg of ["reports 1", "show 1", "stop 1", "grant G1"]) {
    await command("news", arg);
    assert.match(c.log.at(-1)!, /用法.*\/aoa:news open/);
  }
  assert.equal(db.prepare("SELECT count(*) n FROM news_runs").get()!.n, 0);
  const web = await browser("news");
  assert.match((await web.state()).delivery, /浏览器朗读/);
  await web.act("research-topic", "new", { topic: "仓库机器人", source: "模拟检索" }, "manual");
  c.release();
  c.tick();
  await t.waitFor(() => assert.ok(db.prepare("SELECT id FROM outbox WHERE kind='news'").get()));
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='coach_rounds'").get(), undefined);
  await close();
  process.env.AOA_NEWS = "off";
  const off = await c.boot();
  assert.equal(off.commands.has("aoa:news"), false);
  c.tick();
  await off.close();
  process.env.AOA_NEWS = "on";
  const again = await c.boot();
  await again.command("alwayson", "outbox");
  assert.match(c.log.at(-1)!, /News/);
  await again.command("alwayson", nextMail(again.db));
  assert.match(c.log.at(-1)!, /抓取十次/);
  assert.match(c.log.at(-1)!, /\/aoa:news open/);
  assert.equal(c.panels.length, 0);
  assert.equal(c.requests.length, 1);
});

test("从 TUI 到两个网页 · 重启后接答，旧标签页无法重交，News 检索不阻塞批改", async (t) => {
  const c = classroom(t);
  const first = await c.boot();
  const id = String(c.exercise());
  await first.command("alwayson", nextMail(first.db));
  const old = await first.browser("words");
  const initial = await old.state();
  await old.act("answer", id, { revision: initial.quiz.revision, answer: "apple" }, "first");
  assert.equal((await old.state()).quiz.sheet.index, 1);
  await first.close();
  await assert.rejects(old.state);
  process.env.AOA_WORDS = "off";
  const disabled = await c.boot();
  await disabled.command("help");
  assert.doesNotMatch(c.log.at(-1)!, /aoa:words/);
  await disabled.close();
  process.env.AOA_WORDS = "on";
  const { browser, db, command } = await c.boot();
  await command("bot", "thread new 聊天");
  const selected = () => db.prepare("SELECT selected_id FROM sm_selection").get()!.selected_id;
  const chat = selected();
  const words = await browser("words");
  const other = await browser("words");
  const news = await browser("news");
  const { quiz } = await words.state();
  assert.equal(quiz.sheet.index, 1);
  assert.deepEqual(quiz.sheet.answers, ["apple"]);
  await other.act("answer", id, { revision: initial.quiz.revision, answer: "apple" }, "stale", 409);
  await news.act("interest-add", "new", { topic: "仓库机器人" }, "interest");
  c.tick();
  assert.equal(c.requests.length, 0);
  const request = { topic: "仓库机器人", source: "模拟检索" };
  const receipt = await news.act("research-topic", "new", request, "research");
  assert.equal(await news.act("research-topic", "new", request, "research"), receipt);
  c.tick();
  await t.waitFor(() => assert.equal(c.requests.length, 1));
  const args = { revision: quiz.revision, answer: "walk" };
  const [a, b] = await Promise.all([
    words.act("answer", id, args, "answer"),
    other.act("answer", id, args, "answer"),
  ]);
  assert.equal(a, b);
  await other.act("answer", id, args, "different", 409);
  c.tick();
  await t.waitFor(
    () => assert.equal(db.prepare("SELECT status FROM inbox WHERE kind='grade'").get()?.status, "done"),
    { timeout: 10000 },
  );
  c.tick();
  assert.equal(db.prepare("SELECT count(*) n FROM inbox WHERE kind='grade'").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM marks").get()?.n, 2);
  assert.equal((await words.state()).feedback.length, 1);
  assert.equal(c.written(), 0);
  c.release();
  await t.waitFor(() => assert.equal(db.prepare("SELECT count(*) n FROM news_reports").get()?.n, 1));
  // 打开刚入库的简报，不等下一轮归档。
  const state = await news.state();
  assert.equal(state.reports.length, 1);
  assert.equal(state.unread, 1);
  await command("agent", `log ${state.runs[0].job_id}`);
  assert.match(c.log.at(-1)!, /模拟检索/);
  assert.match(await (await news.get("archive/1.html")).text(), /抓取十次/);
  assert.equal((await news.state()).unread, 1);
  assert.equal(c.requests.length, 1);
  assert.equal(selected(), chat);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb, enqueue, mail } from "../runtime/db.ts";
import { openApp, type App } from "../runtime/capabilities.ts";
import {
  addonReceiver,
  connectTelegram,
  type ConnectTelegramOptions,
  type IntentClassifier,
} from "../runtime/telegram.ts";
import { buildClassifierPrompt, parseClassifierResponse } from "../runtime/telegram-router.ts";
import { installGoals, goalsCommand } from "../core/goals.ts";
import type { Receiver, TelegramActionSpec } from "../channels/telegram/index.ts";
import { telegramReceiver as newsTelegramReceiver } from "../apps/news/telegram.ts";

type SentPayload = {
  chat_id: string;
  text: string;
  reply_markup?: { inline_keyboard: Array<Array<{ text: string; url?: string; callback_data?: string }>> };
};

function makeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "tg-router-"));
  const db = openDb(":memory:");
  const oldToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "123:fake";
  t.after(() => {
    db.close();
    if (oldToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = oldToken;
    rmSync(dir, { recursive: true, force: true });
  });

  const site = "mac.example.ts.net";
  const path = join(dir, "channels.json");
  writeFileSync(
    path,
    JSON.stringify({
      telegram: {
        chatIds: ["10", "11"],
        interestChatId: "10",
        notify: true,
        tailscaleReports: site,
      },
    }),
  );

  let updateId = 0;
  let batch: unknown[] = [];
  const sent: SentPayload[] = [];
  const menus: Array<{ commands: Array<{ command: string; description: string }> }> = [];
  const acks: Array<{ callback_query_id: string; text?: string }> = [];
  const reactions: Array<{ chat_id: string; message_id: number; reaction: Array<{ type: string; emoji: string }> }> = [];
  const actions: Array<{ chat_id: string; action: string }> = [];

  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/getUpdates")) return Response.json({ ok: true, result: batch.splice(0) });
    if (url.endsWith("/setMyCommands")) {
      menus.push(body);
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/answerCallbackQuery")) {
      acks.push(body);
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/setMessageReaction")) {
      reactions.push(body);
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/sendChatAction")) {
      actions.push(body);
      return Response.json({ ok: true, result: true });
    }
    assert.ok(url.endsWith("/sendMessage"), url);
    sent.push(body);
    return Response.json({ ok: true });
  });

  function connect(
    opts: Partial<ConnectTelegramOptions> & { receivers?: Receiver[] } = {},
    env: NodeJS.ProcessEnv = { AOA_TELEGRAM: "on", AOA_CHANNELS: path },
  ) {
    const receivers = opts.receivers ?? [];
    return connectTelegram(
      db,
      {
        apps: opts.apps ?? receivers.map((r) => r.app),
        receivers,
        warn: opts.warn ?? (() => {}),
        onReady: opts.onReady,
        remote: opts.remote,
        identity: opts.identity,
        summaries: opts.summaries,
        timers: opts.timers,
        model: opts.model,
        classifier: opts.classifier,
        confirmMode: opts.confirmMode,
        now: opts.now,
      },
      env,
    );
  }

  async function pollMessages(bot: ReturnType<typeof connect>, ...items: Array<[number, string]>) {
    batch = items.map(([chat, text]) => ({
      update_id: ++updateId,
      message: {
        message_id: updateId,
        text,
        chat: { id: chat, type: "private" },
        from: { id: chat, is_bot: false },
      },
    }));
    bot.poll();
    await bot.idle();
  }

  async function pollCallbacks(
    bot: ReturnType<typeof connect>,
    ...items: Array<{ chat: number; data: string; from?: number; isBot?: boolean; chatType?: string }>
  ) {
    batch = items.map((item) => ({
      update_id: ++updateId,
      callback_query: {
        id: `cbq-${updateId}`,
        from: { id: item.from ?? item.chat, is_bot: item.isBot ?? false },
        message: {
          message_id: updateId,
          chat: { id: item.chat, type: item.chatType ?? "private" },
        },
        data: item.data,
      },
    }));
    bot.poll();
    await bot.idle();
  }

  return { db, path, site, sent, menus, acks, reactions, actions, connect, pollMessages, pollCallbacks };
}

function createWordsStubReceiver(onQuiz?: () => number): Receiver {
  let quizSeq = 100;
  const doneJobs = new Set<number>();
  const actions: readonly TelegramActionSpec[] = [
    {
      id: "words.stats",
      progress: true,
      app: "words",
      slash: "/words",
      aliases: ["/words status"],
      menuCommand: { command: "words", description: "查看 Words 学习进度与统计" },
      scope: "manager",
      risk: "read",
      description: "Words 学习进度与统计",
      examples: ["看看背单词进度"],
      nlRules: [
        {
          match(text) {
            if (/^(?:看看|查看)?(?:背单词|单词)(?:学习)?(?:进度|统计)[?？。]*$/.test(text))
              return { args: "", confidence: 0.95 };
          },
        },
      ],
    },
    {
      id: "words.quiz",
      app: "words",
      slash: "/words quiz",
      aliases: ["/quiz"],
      replaced: { "/quiz": "/words quiz" },
      scope: "manager",
      risk: "write",
      description: "Words 生成一组测验题",
      examples: ["给我出一套单词题"],
      nlRules: [
        {
          match(text) {
            if (/^(?:给我|帮我)?(?:出一套|生成一组)(?:单词)?题[。！!]*$/.test(text))
              return { args: "", confidence: 0.94 };
          },
        },
      ],
    },
    {
      id: "words.review",
      app: "words",
      slash: "/words review",
      scope: "manager",
      risk: "read",
      description: "Words 复习状态与定时计划",
      examples: ["还有多少单词要复习"],
      nlRules: [
        {
          match(text) {
            if (/^(?:还有多少单词要复习|查看复习状态)[?？。]*$/.test(text))
              return { args: "", confidence: 0.94 };
          },
        },
      ],
    },
    {
      id: "words.open",
      app: "words",
      slash: "/words open",
      scope: "manager",
      risk: "read",
      description: "Words 本机网页入口说明",
      examples: ["打开单词网页"],
      nlRules: [
        {
          match(text) {
            if (/^(?:打开单词网页|单词练习链接)[?？。]*$/.test(text)) return { args: "", confidence: 0.94 };
          },
        },
      ],
    },
  ];
  return {
    app: "words",
    actions,
    accept({ manager, text }) {
      if (!manager) return;
      if (text === "/words" || text === "/words status")
        return { managed: true, job: null, kind: "reply", body: "📚 Words · CET-4\n待复习 4 词 · 可学新词 10 个" };
      if (text === "/words review")
        return { managed: true, job: null, kind: "reply", body: "🔁 Words 复习状态 · 待复习 4 词" };
      if (text === "/words open")
        return { managed: true, job: null, kind: "reply", body: "🌐 请用 /aoa:words open → 练习。" };
      if (text === "/quiz" || text === "/words quiz") {
        const job = onQuiz ? onQuiz() : ++quizSeq;
        doneJobs.add(job);
        return { managed: true, job, kind: "reply", body: `出题任务 #${job} 已进入 Inbox。` };
      }
    },
    finished: (job) => doneJobs.has(job),
    scheduled: () => [],
    message: ({ kind, body, job }) =>
      kind === "done"
        ? { text: `题单 #${job} 已就绪。请用 /aoa:words open → 练习。` }
        : { text: body },
  };
}

function createRealNewsReceiver(db: ReturnType<typeof openDb>, site: string) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS news_runs(job_id INTEGER PRIMARY KEY,request_id TEXT UNIQUE,topic TEXT,outcome TEXT,question_id INTEGER,schedule_id INTEGER,interest INTEGER);
    CREATE TABLE IF NOT EXISTS news_interests(id INTEGER PRIMARY KEY,name TEXT,state TEXT);
    CREATE TABLE IF NOT EXISTS news_schedules(id INTEGER PRIMARY KEY,binding TEXT);
    CREATE TABLE IF NOT EXISTS news_questions(id INTEGER PRIMARY KEY,question TEXT);
    CREATE TABLE IF NOT EXISTS news_reports(id INTEGER PRIMARY KEY,job_id INTEGER,body TEXT);
  `);
  const commands: string[][] = [];
  const receiver = newsTelegramReceiver(db as never, {
    command(name, args, key, binding) {
      commands.push([name, args, key, ...(binding ? [binding] : [])]);
      if (name === "news") {
        const topic = args.replace(/^topic /, "") || "轮换兴趣";
        const id = Number(
          db.prepare("INSERT INTO news_runs(request_id,topic) VALUES(?,?)").run(key, topic).lastInsertRowid,
        );
        db.prepare(
          "INSERT INTO inbox(id,app,kind,payload,status,created,updated) VALUES(?,'news','news','{}','pending',1,?)",
        ).run(id, Date.now());
      }
      return `已执行 ${name} ${args}`.trim();
    },
    canNotify: () => true,
    origin: () => "https://" + site,
    audioPending: () => false,
  });
  return { receiver, commands };
}

test("青鸟主智能体自然语言与规范斜杠命令共享管线，Outbox 只读不消费未读，内联按钮可触发只读动作", async (t) => {
  const { db, sent, acks, connect, pollMessages, pollCallbacks } = makeFixture(t);
  installGoals(db, "demo-agent-id");
  await goalsCommand(db, "new 坚持每天读论文");
  const now = Date.now();
  db.prepare("INSERT OR REPLACE INTO heartbeat VALUES('main', ?, '待命', '', ?, 12, ?)").run(
    process.pid,
    now,
    now - 180_000,
  );
  const jobId = enqueue(db, "words", { kind: "chat_task" }, now);
  db.prepare("UPDATE inbox SET status='waiting' WHERE id=?").run(jobId);
  mail(db, jobId, "info", "一条本机未读输出", "words");

  const bot = connect({
    identity: {
      agentId: "12345678-1234-4123-8123-1234567890ab",
      name: "青鸟",
      version: "abc123def456",
      registeredAt: now,
      origin: "created",
      document: "# 青鸟\n\n## 使命\n陪伴长期学习与探索。\n\n## 原则\n透明可靠。\n\n## 称呼与约定\n朋友。",
    },
    model: () => "local/test:low",
    timers: () => [{ label: "News · 调研", text: "每天 08:00" }],
  });

  await pollMessages(bot);
  await pollMessages(
    bot,
    [10, "你能做什么"],
    [10, "状态怎么样"],
    [10, "你是谁"],
    [10, "看看长期目标"],
    [10, "有哪些应用"],
    [10, "最近有什么任务"],
    [10, "有未读输出吗"],
    [10, "有什么待审批"],
    [10, "看看定时任务"],
  );

  assert.equal(sent.length, 9);
  assert.match(sent[0].text, /青鸟[\s\S]*\/status[\s\S]*自然语言/);
  assert.ok(sent[0].reply_markup?.inline_keyboard?.length);
  assert.match(sent[1].text, /心跳：待命[\s\S]*主模型：local\/test:low[\s\S]*Outbox：1 项未读/);
  assert.match(sent[2].text, /12345678[\s\S]*陪伴长期学习与探索/);
  assert.match(sent[3].text, /G1 · 进行中 · 坚持每天读论文/);
  assert.match(sent[4].text, /暂无启用的应用/);
  assert.match(sent[5].text, /Inbox · 任务清单[\s\S]*#1/);
  assert.match(sent[6].text, /Outbox · 1 项未读（查看不改变/);
  assert.match(sent[7].text, /\/aoa:inbox[\s\S]*#1/);
  assert.match(sent[8].text, /News · 调研：每天 08:00/);

  // Outbox MUST remain unread after Telegram inspection!
  assert.equal(db.prepare("SELECT status FROM outbox WHERE id=1").get()?.status, "unread");

  // Callback button triggers read-only status & answers callback query
  await pollCallbacks(bot, { chat: 10, data: "cb:run:core.status" });
  assert.equal(sent.length, 10);
  assert.match(sent[9].text, /系统状态/);
  assert.equal(acks.length, 1);

  // Audit records both nl-rule and callback sources
  const sources = db
    .prepare("SELECT source, action_id FROM telegram_intent_audit ORDER BY id")
    .all() as Array<{ source: string; action_id: string }>;
  assert.equal(sources[0].source, "nl-rule");
  assert.equal(sources[0].action_id, "core.help");
  assert.equal(sources.at(-1)?.source, "callback");
  assert.equal(sources.at(-1)?.action_id, "core.status");

  await bot.close();
});

for (const wordsOn of [false, true])
  for (const newsOn of [false, true]) {
    test(`V2.1.2 四种应用组合隔离与动态菜单 · Words=${wordsOn} News=${newsOn}`, async (t) => {
      const { db, site, sent, menus, connect, pollMessages } = makeFixture(t);
      const receivers: Receiver[] = [];
      if (wordsOn) receivers.push(createWordsStubReceiver());
      if (newsOn) receivers.push(createRealNewsReceiver(db, site).receiver);

      const bot = connect({ receivers });
      await pollMessages(bot);
      await pollMessages(bot, [10, "/help"], [10, "看看背单词进度"], [10, "帮我调研人形机器人"], [10, "看看进度"]);

      // BotCommand menu strictly matches enabled apps
      assert.equal(menus.length, 1);
      const cmdNames = menus[0].commands.map((c) => c.command);
      assert.ok(cmdNames.includes("status"));
      assert.equal(cmdNames.includes("words"), wordsOn);
      assert.equal(cmdNames.includes("news"), newsOn);
      // 旧写法照常能用，但不占菜单。
      for (const old of ["quiz", "reports", "interest", "timer", "outbox", "approvals"])
        assert.equal(cmdNames.includes(old), false, old);

      // /help strictly reflects active apps only
      assert.equal(/\/words/.test(sent[0].text), wordsOn);
      assert.equal(/\/news/.test(sent[0].text), newsOn);

      // Words NL only fires when Words is enabled
      assert.equal(
        sent.some((m) => m.text.includes("待复习 4 词")),
        wordsOn,
      );
      // News NL only fires when News is enabled
      assert.equal(
        sent.some((m) => m.text.includes("调研请求 #1")),
        newsOn,
      );
      // Ambiguous "看看进度" triggers disambiguation when multiple progress actions exist,
      // and executes core.inbox directly when both apps are off
      const last = sent.at(-1)!;
      if (!wordsOn && !newsOn) {
        assert.match(last.text, /Inbox · 暂无任务/);
      } else {
        assert.match(last.text, /请选择你想执行的操作/);
        assert.ok(last.reply_markup?.inline_keyboard?.length);
      }

      await bot.close();
    });
  }

test("Words 与 News 自然语言端到端：出题完成通知、白名单调研、最新简报不漏正文、删除需确认且防越权/重放/过期", async (t) => {
  const { db, site, sent, connect, pollMessages, pollCallbacks } = makeFixture(t);
  let fakeNow = 1_700_000_000_000;
  const words = createWordsStubReceiver();
  const { receiver: news, commands } = createRealNewsReceiver(db, site);

  const bot = connect({ receivers: [news, words], now: () => fakeNow });
  await pollMessages(bot);

  // 1. Words NL: review, open, quiz + job completion notification routed back to Words receiver!
  await pollMessages(
    bot,
    [10, "还有多少单词要复习"],
    [10, "打开单词网页"],
    [10, "给我出一套单词题"],
  );
  await pollMessages(bot); // deliver quiz completion notice
  assert.match(sent[0].text, /🧭 \/words review[\s\S]*待复习 4 词/);
  assert.match(sent[1].text, /🧭 \/words open[\s\S]*\/aoa:words open/);
  assert.match(sent[2].text, /🧭 \/words quiz[\s\S]*出题任务 #101/);
  assert.match(sent[3].text, /题单 #101 已就绪/);

  // 2. News NL: manager research + whitelist non-manager research + non-manager isolation
  const beforeNews = sent.length;
  await pollMessages(
    bot,
    [10, "帮我调研一下人形机器人最新进展"],
    [11, "research solid state batteries"],
    [11, "看看新闻兴趣"],
    [11, "有什么待审批"],
    [11, "状态怎么样"],
    [11, "你好"],
  );
  const newsReplies = sent.slice(beforeNews);
  assert.equal(newsReplies.length, 2);
  assert.equal(newsReplies[0].chat_id, "10");
  assert.match(newsReplies[0].text, /🧭 \/news 调研 人形机器人[\s\S]*调研请求 #1/);
  assert.equal(newsReplies[1].chat_id, "11");
  assert.match(newsReplies[1].text, /🧭 \/news 调研 solid state batteries[\s\S]*调研请求 #2/);

  // 3. News latest briefing summary: metadata + Tailscale buttons, NEVER raw body!
  db.exec(`
    UPDATE news_runs SET outcome='report' WHERE job_id=1;
    INSERT INTO news_reports(id, job_id, body) VALUES (7, 1, '绝密报告正文内容不可泄露');
  `);
  const beforeLatest = sent.length;
  await pollMessages(bot, [10, "查看最新简报"]);
  const latestMsg = sent[beforeLatest];
  assert.match(latestMsg.text, /最近简报[\s\S]*#1 · 人形机器人/);
  assert.doesNotMatch(latestMsg.text, /绝密报告正文内容不可泄露/);
  assert.ok(JSON.stringify(latestMsg.reply_markup).includes(`https://${site}/7.html`));

  // 4. Destructive NL "删除兴趣 1" requires confirmation; cross-chat hijack fails; confirm works once; replay fails
  const beforeConfirm = sent.length;
  await pollMessages(bot, [10, "删除兴趣 1"]);
  const confirmPrompt = sent[beforeConfirm];
  assert.match(confirmPrompt.text, /请确认执行[\s\S]*\/news interests remove 1/);
  const confirmCb = confirmPrompt.reply_markup!.inline_keyboard[0][0].callback_data!;
  assert.ok(confirmCb.startsWith("cb:confirm:"));

  // Chat 11 tries to hijack manager's confirmation token -> rejected, command NOT run!
  const cmdCountBefore = commands.length;
  await pollCallbacks(bot, { chat: 11, data: confirmCb });
  assert.equal(commands.length, cmdCountBefore);

  // Manager confirms -> runs exactly once
  await pollCallbacks(bot, { chat: 10, data: confirmCb });
  assert.equal(commands.length, cmdCountBefore + 1);
  assert.deepEqual(commands.at(-1)?.slice(0, 2), ["interest", "remove 1"]);

  // Replay of same confirmation token -> rejected!
  await pollCallbacks(bot, { chat: 10, data: confirmCb });
  assert.equal(commands.length, cmdCountBefore + 1);
  assert.match(sent.at(-1)!.text, /已过期或已执行/);

  // Expired confirmation (advance clock past 5 minutes) -> rejected!
  await pollMessages(bot, [10, "每 2 小时调研一次"]);
  const timerConfirmCb = sent.at(-1)!.reply_markup!.inline_keyboard[0][0].callback_data!;
  fakeNow += 301_000;
  await pollCallbacks(bot, { chat: 10, data: timerConfirmCb });
  assert.match(sent.at(-1)!.text, /已过期或已执行/);

  await bot.close();
});

test("二级异步模型分类器（mock）：高置信度直行、中置信度确认、消歧、拦截幻觉与未启用动作、异常回落隔离对话", async (t) => {
  const { db, path, site, sent, reactions, actions, connect, pollMessages } = makeFixture(t);
  installGoals(db, "demo-agent-id");
  await goalsCommand(db, "new 探索聚变能源");
  const { receiver: news } = createRealNewsReceiver(db, site);

  const chatSubmissions: string[][] = [];
  const remote = {
    submit: (...args: string[]) => chatSubmissions.push(args),
    finished: () => true,
    result: (event: number) => `青鸟聊天回复 #${event}`,
  };

  const seenCatalogs: string[][] = [];
  const classifier: IntentClassifier = async ({ text, actions }) => {
    seenCatalogs.push(actions.map((a) => a.id));
    if (text === "帮我看下我立过的长期 flag") {
      return { kind: "action", actionId: "core.goals", args: "", confidence: 0.91 };
    }
    if (text === "最近可控核聚变有没有啥大新闻") {
      return { kind: "action", actionId: "news.research", args: "可控核聚变", confidence: 0.78 };
    }
    if (text === "来一套单词吧") {
      // Hallucinated / disabled app action (Words is OFF!)
      return { kind: "action", actionId: "words.quiz", args: "", confidence: 0.99 };
    }
    if (text === "我要查一下") {
      return {
        kind: "clarify",
        candidates: [
          { actionId: "core.status", label: "系统状态" },
          { actionId: "news.latest", label: "最新简报" },
        ],
      };
    }
    if (text === "触发模型异常") {
      throw new Error("simulated timeout");
    }
    return { kind: "chat" };
  };

  // Words is intentionally NOT mounted (News-only + remote chat ON)
  const bot = connect(
    { receivers: [news], remote, classifier },
    { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_TELEGRAM_CHAT: "on" },
  );

  await pollMessages(bot);

  // 1. High-confidence read action -> executed immediately
  await pollMessages(bot, [10, "帮我看下我立过的长期 flag"]);
  assert.match(sent.at(-1)!.text, /G1 · 进行中 · 探索聚变能源/);
  assert.ok(!seenCatalogs[0].includes("words.quiz"));
  assert.ok(!seenCatalogs[0].some((id) => id.includes("local_only")));

  // 2. Costly action from LLM classifier -> prompts confirmation, plain-text "确认" executes!
  await pollMessages(bot, [10, "最近可控核聚变有没有啥大新闻"]);
  assert.match(sent.at(-1)!.text, /请确认执行[\s\S]*\/news 可控核聚变/);
  await pollMessages(bot, [10, "确认"]);
  assert.match(sent.at(-1)!.text, /调研请求 #1[\s\S]*可控核聚变/);

  // 3. Disabled/hallucinated action -> rejected & safely falls back to isolated remote chat (no noisy ack bubble!)
  const sentBeforeChat = sent.length;
  await pollMessages(bot, [10, "来一套单词吧"]);
  assert.equal(chatSubmissions.length, 1);
  assert.equal(chatSubmissions[0][2], "来一套单词吧");
  await pollMessages(bot);
  assert.deepEqual(
    sent.slice(sentBeforeChat).map((m) => m.text),
    ["青鸟聊天回复 #1"],
  );
  assert.ok(reactions.some((r) => r.reaction[0]?.emoji === "👀"));
  assert.ok(actions.some((a) => a.action === "typing"));

  // 4. Clarify -> disambiguation card -> "取消" cancels cleanly
  await pollMessages(bot, [10, "我要查一下"]);
  assert.match(sent.at(-1)!.text, /请选择你想执行的操作/);
  await pollMessages(bot, [10, "取消"]);
  assert.equal(sent.at(-1)!.text, "已取消操作。");

  // 5. Classifier error -> graceful fallback to isolated chat
  await pollMessages(bot, [10, "触发模型异常"]);
  assert.equal(chatSubmissions.length, 2);
  assert.equal(chatSubmissions[1][2], "触发模型异常");

  // Prompt & parser helper unit checks
  const prompt = buildClassifierPrompt({
    text: "查一下目标",
    actions: [{ id: "core.goals", app: "core", slash: "/goals", description: "查看目标", risk: "read" }],
  });
  assert.match(prompt, /不能调用任何工具/);
  assert.match(prompt, /core\.goals/);
  assert.deepEqual(
    parseClassifierResponse('```json\n{"kind":"action","actionId":"core.goals","confidence":0.9}\n```'),
    { kind: "action", actionId: "core.goals", args: "", confidence: 0.9 },
  );
  assert.deepEqual(parseClassifierResponse("not json at all"), { kind: "chat" });

  await bot.close();
});

test("安全边界：本机独占操作（斜杠与自然语言）硬拦截不进模型，伪造 callback_query 被拒绝", async (t) => {
  const { db, path, sent, acks, connect, pollMessages, pollCallbacks } = makeFixture(t);
  const remoteCalls: string[][] = [];
  const remote = {
    submit: (...args: string[]) => remoteCalls.push(args),
    finished: () => true,
    result: (event: number) => "reply " + event,
  };

  const bot = connect(
    { remote },
    { AOA_TELEGRAM: "on", AOA_CHANNELS: path, AOA_TELEGRAM_CHAT: "on" },
  );
  await pollMessages(bot);

  await pollMessages(
    bot,
    [10, "/approve 1"],
    [10, "/deny 2"],
    [10, "/grant G1 news 7 3 1"],
    [10, "/revoke G1"],
    [10, "/goals cancel G1"],
    [10, "帮我批准任务 1"],
    [10, "拒绝审批 2"],
    [10, "授权 news 7 天"],
    [10, "撤回 news 授权"],
    [10, "取消目标 G1"],
  );

  // Zero calls to remote chat! Every single one hard-blocked with TUI guidance!
  assert.equal(remoteCalls.length, 0);
  assert.equal(sent.length, 10);
  for (const msg of sent) assert.match(msg.text, /仅限本机终端/);
  assert.equal(
    db.prepare("SELECT count(*) n FROM telegram_intent_audit WHERE source='blocked'").get()?.n,
    10,
  );

  // Spoofed callback_query attempts are all rejected silently (0 replies, 0 acks)
  const sentBefore = sent.length;
  await pollCallbacks(
    bot,
    { chat: 10, data: "cb:run:core.status", isBot: true },
    { chat: 10, data: "cb:run:core.status", chatType: "group" },
    { chat: 10, from: 11, data: "cb:run:core.status" },
    { chat: 99, data: "cb:run:core.status" },
    { chat: 10, data: "cb:run:core.status\nspoof" },
    { chat: 11, data: "cb:run:core.status" }, // non-manager cannot trigger manager-only action
  );
  assert.equal(sent.length, sentBefore);
  assert.equal(acks.length, 0);

  await bot.close();
});

test("第三方应用声明式 telegramActions（自然语言关键词 + 二次确认）与传统 telegram 自然语言触发", async (t) => {
  const { db, sent, connect, pollMessages } = makeFixture(t);
  const memoApp: App = {
    id: "memo",
    version: 1,
    channels: ["telegram"],
    capabilities: ["telegram", "storage"],
    commands: {},
    tasks: {},
    telegramActions: [
      {
        id: "add",
        subcommand: "add",
        description: "记录一条备忘",
        examples: ["记一下 明天交作业"],
        keywords: ["记一下", "添加备忘"],
        risk: "write",
        run: (args, api) => {
          api.put("last", args);
          return `📝 已记录：${args}`;
        },
      },
      {
        id: "clear",
        subcommand: "clear",
        description: "清空所有备忘",
        keywords: ["清空备忘"],
        risk: "write",
        confirm: true,
        run: (_args, api) => {
          api.put("last", "");
          return "🗑️ 已清空备忘";
        },
      },
    ],
  };
  const helloApp: App = {
    id: "hello",
    version: 1,
    channels: ["telegram"],
    capabilities: ["telegram"],
    commands: {},
    tasks: {},
    telegram: (args) => `你好，${args || "世界"}`,
  };

  const signal = new AbortController().signal;
  const memoApi = openApp(db, memoApp, signal).api;
  const helloApi = openApp(db, helloApp, signal).api;
  const bot = connect({
    receivers: [addonReceiver(db, memoApp, memoApi)!, addonReceiver(db, helloApp, helloApi)!],
  });

  await pollMessages(bot);
  await pollMessages(bot, [10, "记一下 买牛奶"], [10, "用 hello 青鸟"], [10, "清空备忘"]);

  assert.equal(memoApi.get("last"), "买牛奶");
  assert.match(sent[0].text, /已记录：买牛奶/);
  assert.match(sent[1].text, /你好，青鸟/);
  // Clear required confirmation -> not cleared yet!
  assert.match(sent[2].text, /请确认执行[\s\S]*\/memo clear/);
  assert.equal(memoApi.get("last"), "买牛奶");

  await pollMessages(bot, [10, "确认"]);
  assert.equal(memoApi.get("last"), "");
  assert.match(sent[3].text, /已清空备忘/);

  await bot.close();
});

test("/outbox open 显示单条内容并附阅读按钮，不标为已读，终端才能看的不外发", async (t) => {
  const { db, site, sent, connect, pollMessages } = makeFixture(t);
  const { receiver } = createRealNewsReceiver(db, site);
  const now = Date.now();
  const job = enqueue(db, "news", { kind: "news" }, now);
  db.prepare("INSERT INTO news_runs(job_id,topic,outcome) VALUES(?,'机器人','report')").run(job);
  db.prepare("INSERT INTO news_reports VALUES(6,?,'秘密正文')").run(job);
  mail(db, job, "news", "简报 · 控制权确认", "news");
  mail(db, enqueue(db, "words", { kind: "grade" }, now), "feedback", "第 2 题答对了", "words");
  mail(db, enqueue(db, "hidden", { kind: "x" }, now), "x", "没有获准外发", "hidden");
  const bot = connect({ receivers: [receiver, createWordsStubReceiver()] });
  await pollMessages(bot);
  await pollMessages(
    bot,
    [10, "/outbox open 1"],
    [10, "/outbox open 2"],
    [10, "/outbox open 3"],
    [10, "/outbox open 99"],
    [10, "/outbox list"],
  );

  assert.match(sent[0].text, /机器人 · #1/);
  assert.doesNotMatch(sent[0].text, /秘密正文/);
  assert.equal(sent[0].reply_markup?.inline_keyboard[0][0].url, `https://${site}/6.html`);
  assert.match(sent[1].text, /第 2 题答对了/);
  assert.equal(sent[1].reply_markup, undefined);
  assert.doesNotMatch(sent[2].text, /没有获准外发/);
  assert.match(sent[2].text, /本机/);
  assert.match(sent[3].text, /没有输出 #99/);
  assert.match(sent[4].text, /Outbox · 3 项未读[^]*\/inbox 任务号/);
  assert.equal(db.prepare("SELECT count(*) n FROM outbox WHERE status='unread'").get()?.n, 3);

  await pollMessages(bot, [11, "/outbox open 1"]);
  assert.equal(sent.length, 5);
});

test("宿主命令收到不支持的参数时说明用法，不悄悄忽略", async (t) => {
  const { sent, connect, pollMessages } = makeFixture(t);
  const bot = connect();
  await pollMessages(bot);
  await pollMessages(
    bot,
    [10, "/inbox 335 now"],
    [10, "/outbox open abc"],
    [10, "/status now"],
    [10, "/start payload"],
    [10, "/inbox"],
  );
  assert.match(sent[0].text, /不支持[^]*335[^]*\/inbox/);
  assert.match(sent[1].text, /不支持[^]*open abc[^]*\/inbox 任务号/);
  assert.match(sent[2].text, /不支持[^]*now/);
  assert.doesNotMatch(sent[3].text, /不支持/);
  assert.match(sent[4].text, /Inbox/);
});

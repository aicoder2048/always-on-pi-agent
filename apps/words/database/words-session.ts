import type { Receiver, TelegramActionSpec } from "../../../channels/telegram/index.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Attempt } from "../../../runtime/sessions/index.ts";
import type { HostOptions, SessionMail, SessionBridge } from "../../../runtime/session-host.ts";
import { agentName } from "../../../core/config.ts";
import { enqueue, transaction } from "../../../runtime/db.ts";
import { scopedDatabase } from "../../../runtime/storage.ts";
import { back, record, skip } from "../ui/answer-sheet.ts";
import { restoreUnreadHints } from "./words-goals.ts";
import { openRounds } from "./words-rounds.ts";
import { describeOutput } from "../ui/inspection.ts";
import { feedbackCard, questionCard, quizCard } from "../ui/learning.ts";
import { queueQuiz } from "../loop.ts";
import { reviews, studyPlan } from "./memory.ts";
import type { Task } from "../prompts.ts";
import { replyCard, replyMessage } from "../replies.ts";
import { createWordsWeb } from "./words-web.ts";
import { chatBlocker } from "../smalltalk.ts";
import { timerState } from "../timers.ts";

export function install(db: DatabaseSync) {
  transaction(db, () => {
    // 正常退出前记录还没有输出的定时任务。异常退出时，停用检查也要覆盖这批任务。
    db.exec("CREATE TABLE IF NOT EXISTS coach_schema(version INTEGER PRIMARY KEY, active INTEGER NOT NULL)");
    const schema = db.prepare("SELECT version FROM coach_schema").get();
    if (schema) {
      if (schema.version !== 1) throw new Error("会话练习数据库版本不兼容。");
      if (!db.prepare("SELECT 1 FROM pragma_table_info('coach_rounds') WHERE name='revision'").get())
        db.exec("ALTER TABLE coach_rounds ADD COLUMN revision INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE coach_schema SET active=1");
      return;
    }
    db.exec(`
      INSERT INTO coach_schema VALUES (1,1);
      CREATE TABLE coach_dispatches(
        source_key TEXT PRIMARY KEY, job_id INTEGER NOT NULL UNIQUE REFERENCES inbox(id)
      );
      CREATE TABLE coach_rounds(
        quiz_id INTEGER PRIMARY KEY REFERENCES inbox(id), session_id INTEGER NOT NULL,
        quiz TEXT NOT NULL, words TEXT NOT NULL, sheet TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('answering','grading','detached','completed','failed','abandoned','hidden')),
        grade_id INTEGER UNIQUE REFERENCES inbox(id), revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX coach_active_round ON coach_rounds((1))
        WHERE status IN ('answering','grading','detached');
    `);
  });
}

export function pending(db: DatabaseSync) {
  const pending: string[] = [];
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='coach_dispatches'").get()) return pending;
  const owner = db.prepare("SELECT 1 FROM pragma_table_info('inbox') WHERE name='app'").get()
    ? "app='words'"
    : "kind IN ('quiz','grade','chat_task','smalltalk')";
  for (const row of db
    .prepare(
      `
    SELECT quiz_id,session_id FROM coach_rounds WHERE status IN ('answering','grading','detached')
  `,
    )
    .all())
    pending.push(`会话 ${row.session_id} 的练习 #${row.quiz_id}`);
  for (const row of db
    .prepare(
      `
    SELECT id AS job_id FROM inbox
    WHERE (status IN ('pending','running','waiting') OR id IN (SELECT job_id FROM outbox WHERE status='unread'))
    AND ${owner} AND ((SELECT active FROM coach_schema) OR id IN (SELECT job_id FROM coach_dispatches))
  `,
    )
    .all())
    pending.push(`任务 #${row.job_id}`);
  return pending;
}

function jobRef(job: number) {
  return `job:${job}`;
}

export function attach(opts: HostOptions, bridge: SessionBridge) {
  const { db, unit, ctx, show, quizUnavailable, submitted, approvals, enqueueTool } = opts;
  if (!quizUnavailable || !submitted || !approvals || !enqueueTool) throw new Error("缺少 Words 会话配置。");
  const { sm, selected, divider, displayHistory, activity, unread, consume } = bridge;
  const rounds = openRounds(db, selected, link, submitted, bridge.inputOwner);
  const { active, edit, done, reconcile } = rounds;
  const round = opts.webOnly ? () => undefined : rounds.round;
  const webPractice =
    process.env.AOA_WEB === "off"
      ? "请取消 AOA_WEB=off 并重启，再进入 Words 练习。"
      : "请用 /aoa:words open → 练习。";
  const current = active();
  bridge.inputOwner(current?.gradeId ? undefined : current?.session);

  function link(key: string, job: number, session: number) {
    db.prepare("INSERT INTO coach_dispatches VALUES (?,?)").run(key, job);
    sm.bind(jobRef(job), session);
  }
  function newQuiz(key: string, session?: number, select = true) {
    const r = active();
    if (r) {
      const instruction = opts.webOnly ? webPractice : `用 /aoa:thread open ${r.session} 返回。`;
      return `会话 ${r.session} 有未完成的练习。${instruction}`;
    }
    const job = queueQuiz(db, session ? "chat" : "command");
    if (!job) {
      const pending = db
        .prepare(
          `
        SELECT id FROM inbox WHERE app='words' AND kind IN ('quiz','grade') AND status IN ('pending','running','waiting')
        UNION SELECT job_id FROM outbox WHERE app='words' AND kind='quiz' AND status='unread' LIMIT 1
      `,
        )
        .get();
      const owner = pending && sm.lookup(jobRef(Number(pending.id)));
      if (!owner) return quizUnavailable!();
      const instruction = opts.webOnly ? webPractice : "用 /aoa:outbox 查看。";
      return `会话 ${owner} 的练习还在处理中或等你打开。${instruction}`;
    }
    const id = session ?? sm.ensure(jobRef(job), "单词练习", "quiz");
    link(key, job, id);
    if (!session && select) sm.select(id);
    const instruction = opts.webOnly ? webPractice : "用 /aoa:outbox 查看。";
    return `出题任务 #${job} 已进入 Inbox。子 Agent 出题后，${instruction}`;
  }
  function dispatch(attempt: Attempt, callId: string, request: string, quiz: boolean) {
    const running = sm.snapshot().running;
    if (bridge.closed() || running?.runId !== attempt.runId || running.sessionId !== attempt.sessionId)
      throw new Error("本次运行已结束。");
    const key = `tool:${attempt.eventId}:${callId}`;
    return transaction(db, () => {
      const old = db.prepare("SELECT job_id FROM coach_dispatches WHERE source_key=?").get(key);
      if (old) return `任务 #${old.job_id} 已进入 Inbox。`;
      if (quiz) return newQuiz(key, attempt.sessionId);
      const job = enqueue(db, { kind: "chat_task", request });
      link(key, job, attempt.sessionId);
      return `请求 #${job} 已进入 Inbox。`;
    });
  }
  function quiz() {
    if (opts.webOnly) return webPractice;
    const r = round();
    if (r && !r.gradeId) {
      rounds.present(r);
      return quizCard(r.quiz, r.words.length, r.sheet);
    }
    const before = selected();
    const result = transaction(db, () => newQuiz(`command:${randomUUID()}`));
    if (selected() !== before) divider();
    return result;
  }

  function owner(mail: SessionMail) {
    if (!mail.job_id || !mail.payload) return;
    const ref = jobRef(mail.job_id);
    const bound = sm.lookup(ref);
    if (bound) return bound;
    const task: Task = JSON.parse(mail.payload);
    const title =
      task.kind === "smalltalk"
        ? "闲聊"
        : task.kind === "quiz" && task.source === "timer"
          ? "定时复习"
          : `历史任务 #${mail.job_id}`;
    return transaction(db, () => {
      db.prepare("INSERT OR IGNORE INTO coach_dispatches VALUES (?,?)").run(ref, mail.job_id);
      return sm.ensure(ref, title, task.kind);
    });
  }
  function context(mail: SessionMail) {
    if (mail.kind === "smalltalk") return `「${agentName}主动闲聊」${mail.body}`;
    if (mail.kind === "feedback" && mail.payload) {
      const task: Task = JSON.parse(mail.payload);
      if (task.kind === "grade")
        return replyMessage(`原题\n${task.quiz}\n学生作答\n${task.answer}\n批改\n${mail.body}`);
    }
    return replyMessage(mail.body);
  }
  function open(mail: SessionMail, manual: boolean) {
    const { id, job_id, kind, body, payload } = mail;
    if (opts.webOnly && kind === "quiz") {
      if (process.env.AOA_WEB !== "off" && !active()) openWebQuiz(id);
      return show(webPractice);
    }
    const session = owner(mail);
    const switchTo = manual && kind !== "approval" && session;
    const preview = switchTo && switchTo !== selected() ? sm.preview(switchTo) : [];
    const practice = transaction(db, () => {
      consume(id);
      if (switchTo) sm.select(switchTo);
      if (!session || kind === "approval") return;
      if (kind === "quiz") return rounds.begin(job_id!, session, body, payload!);
      sm.accept({ id: session, key: `outbox:${id}`, kind: "context", text: context(mail) });
      if (kind === "feedback")
        db.prepare("UPDATE coach_rounds SET status='completed' WHERE grade_id=?").run(job_id);
    });
    if (switchTo) {
      divider();
      displayHistory(switchTo, preview);
    }
    if (!session) return show({ title: "历史输出 · 仅供查看", rows: [{ text: body }] });
    if (practice) {
      rounds.present();
      show(quizCard(body, practice.count, practice.sheet));
      if (practice.sheet.total > 1) show(questionCard(body, practice.sheet));
    } else if (kind === "approval") show(approvals!());
    else if (kind === "feedback") show(feedbackCard(body));
    else if (kind === "smalltalk") {
      show({
        title: `${agentName} · 闲聊`,
        rows: [{ text: body }],
        badge: "Timer → Inbox → Worker → Outbox → TUI",
        hint: "直接输入就能接着聊    /aoa:words open 设置闲聊",
      });
      if (!manual) bridge.target(session);
    } else show(replyCard(body));
  }

  function describe(mail: SessionMail) {
    const session = owner(mail);
    if (!session) return { text: "历史输出 · 仅供查看" };
    const book = mail.kind === "quiz" ? reviews(db) : [];
    const desc = describeOutput(db, mail.kind, mail.job_id!, book);
    return { text: `会话 ${session} · ${desc.name}`, detail: mail.kind === "quiz" ? desc.text : undefined };
  }

  let lastReminder = 0;
  function deliver() {
    reconcile();
    const items = unread().map((mail) => ({ mail, session: owner(mail) }));
    const current = selected();
    const state = activity();
    const newMail = new Set<number>();
    for (const { session, mail } of items) {
      if (opts.webOnly && session && mail.kind === "quiz" && mail.id > lastReminder) {
        lastReminder = mail.id;
        ctx.ui.notify(`会话 ${session} 的练习已出题。${webPractice}`, "info");
      } else if (session && session !== current && mail.kind !== "smalltalk" && mail.id > lastReminder) {
        newMail.add(session);
        lastReminder = mail.id;
      }
    }
    for (const id of newMail) {
      const count = items.filter((item) => item.session === id).length;
      ctx.ui.notify(`会话 ${id} 有 ${count} 项未读。用 /aoa:outbox list 查看。`, "info");
    }
    if (state.busy) return;
    const answering = round();
    const next = items.find(({ mail, session }) => {
      if (!session) return false;
      if (mail.kind === "smalltalk") return !chatBlocker(db, unit, state, mail.id);
      if (session !== current || answering) return false;
      if (mail.kind === "feedback")
        return !db
          .prepare("SELECT 1 FROM coach_rounds WHERE grade_id=? AND status='hidden'")
          .get(mail.job_id);
      return mail.kind === "info";
    });
    if (next) open(next.mail, false);
  }

  function openWebQuiz(id: number) {
    transaction(db, () => {
      restoreUnreadHints(db);
      const mail = unread().find((item) => item.id === id && item.kind === "quiz");
      if (!mail) throw new Error("练习已打开或不再可用，请刷新。");
      const session = owner(mail);
      if (!session || !mail.job_id || !mail.payload) throw new Error("找不到原题单。");
      rounds.begin(mail.job_id, session, mail.body, mail.payload);
      consume(id);
    });
  }
  const wordsActions: readonly TelegramActionSpec[] = [
    {
      id: "words.stats",
      app: "words",
      slash: "/words",
      aliases: ["/words status"],
      menuCommand: { command: "words", description: "查看 Words 学习进度与统计" },
      scope: "manager",
      risk: "read",
      description: "Words 学习进度与统计",
      examples: ["看看背单词进度", "今天学了多少词"],
      nlRules: [
        {
          match(text) {
            if (
              /^(?:(?:看看|查一下|查看|查询)?(?:我的?)?(?:背单词|单词|词汇|words)(?:学习)?(?:进度|统计|情况|状态)|今天学了多少(?:单词|词)|words\s*(?:stats|status|progress))[?？!！。]*$/i.test(
                text,
              )
            )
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
      menuCommand: { command: "quiz", description: "发起一次单词出题练习" },
      scope: "manager",
      risk: "write",
      description: "Words 生成一组测验题",
      examples: ["给我出一套单词题", "来一组背单词测验"],
      nlRules: [
        {
          match(text) {
            if (
              /^(?:(?:帮我|给我|请)?(?:出|生成|来)(?:一套|一组|一份|次|个)?(?:单词|英语|词汇|背单词)?(?:题|题目|测验|测试|练习)|(?:开始|我要)?(?:背单词|单词)(?:出题|测验|练习)|(?:generate|start|new)\s+(?:a\s+)?quiz)[。！!？?]*$/i.test(
                text,
              )
            )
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
      examples: ["查看复习状态", "还有多少单词要复习"],
      nlRules: [
        {
          match(text) {
            if (
              /^(?:(?:看看|查一下|查看)?(?:单词)?(?:复习(?:状态|情况|计划|进度)|待复习(?:单词|情况)?)|还有多少(?:单词|词)(?:要|需要|待)?复习|words\s+review)[?？!！。]*$/i.test(
                text,
              )
            )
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
      examples: ["打开单词网页", "单词练习链接"],
      nlRules: [
        {
          match(text) {
            if (
              /^(?:(?:打开|进入|怎么(?:打开|去))?(?:单词|words)(?:练习)?(?:网页|链接|页面|入口)|open\s+words)[?？!！。]*$/i.test(
                text,
              )
            )
              return { args: "", confidence: 0.94 };
          },
        },
      ],
    },
  ];
  const telegram: Receiver = {
    app: "words",
    help: "Words · /words · /words quiz (/quiz) · /words review · /words open",
    actions: wordsActions,
    accept({ manager, key, text }) {
      if (!manager) return;
      if (text === "/words" || text === "/words status") {
        const { bookTitle, due, available, used, limit } = studyPlan(db);
        const current = active();
        const roundLine = current
          ? current.gradeId
            ? `当前练习：已交卷，等待批改（任务 #${current.gradeId}）`
            : `当前练习：第 ${current.sheet.index + 1}/${current.sheet.total} 题（会话 ${current.session}）`
          : "当前练习：空闲";
        return {
          managed: true,
          kind: "reply",
          job: null,
          body: [
            `📚 Words · ${bookTitle}`,
            `待复习 ${due} 词 · 可学新词 ${available} 个 · 今日新词 ${used}/${limit}`,
            roundLine,
          ].join("\n"),
        };
      }
      if (text === "/words review") {
        const { bookTitle, due, available } = studyPlan(db);
        const store = scopedDatabase(db, "words");
        const reviewTimer = timerState(store, "review").text;
        const chatTimer = timerState(store, "smalltalk").text;
        const current = active();
        const roundLine = current
          ? current.gradeId
            ? `进行中：已交卷待批改（#${current.gradeId}）`
            : `进行中：第 ${current.sheet.index + 1}/${current.sheet.total} 题`
          : "当前无未完成题单";
        return {
          managed: true,
          kind: "reply",
          job: null,
          body: [
            `🔁 Words 复习状态 · ${bookTitle}`,
            `待复习 ${due} 词 · 今日可学新词 ${available} 个`,
            roundLine,
            `复习定时：${reviewTimer}`,
            `主动闲聊：${chatTimer}`,
          ].join("\n"),
        };
      }
      if (text === "/words open") {
        return {
          managed: true,
          kind: "reply",
          job: null,
          body: `🌐 Words 网页仅在本机回环地址运行，无法从 Telegram 远程直连。\n${webPractice}`,
        };
      }
      if (text !== "/quiz" && text !== "/words quiz") return;
      const body = process.env.AOA_WEB === "off" ? webPractice : newQuiz(key, undefined, false);
      const job = db.prepare("SELECT job_id FROM coach_dispatches WHERE source_key=?").get(key)?.job_id;
      return { managed: true, kind: "reply", job: job ? Number(job) : null, body };
    },
    scheduled: () => [],
    finished: (job) =>
      !!db
        .prepare(
          "SELECT 1 FROM inbox WHERE id=? AND app='words' AND kind='quiz' AND status IN ('done','failed','denied','cancelled')",
        )
        .get(job),
    message({ kind, body, job }) {
      if (kind === "reply") return { text: body };
      if (kind !== "done" || job === null) return false;
      const row = db.prepare("SELECT status FROM inbox WHERE id=? AND app='words' AND kind='quiz'").get(job);
      if (!row) return false;
      return {
        text:
          row.status === "done"
            ? `题单 #${job} 已就绪。请用 /aoa:words open → 练习。`
            : `出题任务 #${job} 未完成，请在本机查看。`,
      };
    },
  };
  const web = createWordsWeb(db, unit, {
    active,
    editRound: rounds.editRound,
    closed: bridge.closed,
    start: (key) => transaction(db, () => newQuiz(key, undefined, false)),
    open: openWebQuiz,
    finish: rounds.finish,
    timer: opts.timer,
  });
  return {
    web,
    telegram,
    owner,
    describe,
    open,
    deliver,
    round,
    quiz,
    done: () => (opts.webOnly ? webPractice : done()),
    reconcile,
    tools: (attempt: Attempt) => [enqueueTool((id, request, quiz) => dispatch(attempt, id, request, quiz))],
    answering: () => !!active(),
    input: (text: string) => (round() ? edit((sheet) => record(sheet, text)) : undefined),
    skip: () => (opts.webOnly ? webPractice : edit(skip)),
    back: () => (opts.webOnly ? webPractice : edit(back)),
    denied(id: number) {
      const mail = unread().findLast((item) => item.job_id === id && item.kind === "info");
      if (mail && owner(mail) === selected()) return open(mail, false);
      return `已拒绝任务 #${id}。`;
    },
    detail() {
      const r = active();
      if (r)
        return {
          session: r.session,
          text: r.gradeId ? "批改中" : `第 ${r.sheet.index + 1}/${r.sheet.total} 题`,
        };
    },
    restore() {
      const r = round();
      if (r && !r.gradeId) {
        rounds.present(r);
        show(r.sheet.whole ? quizCard(r.quiz, r.words.length, r.sheet) : questionCard(r.quiz, r.sheet));
      }
    },
    jobs(interrupted: number) {
      return (
        db
          .prepare("SELECT job_id FROM coach_dispatches WHERE source_key LIKE ?")
          .all(`tool:${interrupted}:%`)
          .map((row) => `#${row.job_id}`)
          .join("、") || "无"
      );
    },
    close() {
      transaction(db, () => {
        reconcile();
        db.exec(`
          INSERT OR IGNORE INTO coach_dispatches
            SELECT 'job:'||id,id FROM inbox WHERE app='words' AND
              (status IN ('running','pending','waiting') OR id IN (SELECT job_id FROM outbox WHERE app='words' AND status='unread'));
          UPDATE coach_schema SET active=0;
        `);
      });
    },
  };
}

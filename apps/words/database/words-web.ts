import type { DatabaseSync } from "node:sqlite";
import type { WebApp, WebAction } from "../../../channels/web/app.ts";
import { wordsEnabled } from "../../../core/config.ts";
import { forgetPreference, notes, remember, studySnapshot, type Unit } from "./memory.ts";
import type { Card } from "../../../channels/tui/cards.ts";
import { timerSettings } from "../timers.ts";
import type { openRounds } from "./words-rounds.ts";
import { requestDelete } from "./word-delete.ts";
import { back, current, parseQuestions, record, skip } from "../ui/answer-sheet.ts";
import { summary, ladder } from "../ui/learning.ts";
import { permissions } from "../tools.ts";
import { addWord, bookChoices, bookRevision, checkBookRevision, parseWords, switchBook } from "../words.ts";
import { readFileSync } from "node:fs";

const htmlPath = new URL("../web/index.html", import.meta.url);
const cssPath = new URL("../web/styles.css", import.meta.url);
const jsPath = new URL("../web/app.js", import.meta.url);

function renderPage() {
  const html = readFileSync(htmlPath, "utf8");
  const css = readFileSync(cssPath, "utf8").replace(/<\/style/gi, "<\\/style");
  const js = readFileSync(jsPath, "utf8").replace(/<\/script/gi, "<\\/script");
  return html.replace("/* @words-styles */", () => css).replace("/* @words-script */", () => js);
}

type Practice = Pick<ReturnType<typeof openRounds>, "active" | "editRound"> & {
  start(key: string): string;
  open(id: number): void;
  closed(): boolean;
  finish?(job: number, revision: number): string;
  timer?(args: string): Card | string;
};

const timerCommands = {
  "review-pause": "pause",
  "review-resume": "resume",
  "chat-pause": "chat pause",
  "chat-resume": "chat resume",
  "chat-strict": "chat strict",
  "chat-relaxed": "chat relaxed",
  "chat-now": "chat now",
  "chat-default": "chat every default",
} as const;

function timerCommand(action: string, args: WebAction["args"]) {
  if (action === "chat-interval") {
    const minutes = args.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
      throw new Error("请输入 1 到 1440 分钟的整数间隔。");
    return `chat every ${minutes}m`;
  }
  if (Object.hasOwn(timerCommands, action)) return timerCommands[action as keyof typeof timerCommands];
}

function string(value: unknown, name: string, max = 1500) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new Error(`请填写有效的${name}。`);
  return value;
}

function preferenceKey(value: unknown) {
  let key = string(value, "偏好名称", 64).trim();
  if (/^words\./i.test(key)) key = key.slice(6);
  if (!key || key.toLowerCase() === "name" || /^(core|news)\./i.test(key))
    throw new Error("不能修改青鸟称呼或其他模块的记忆。");
  if (!/^[\p{L}\p{N}._-]{1,64}$/u.test(key))
    throw new Error("偏好名称只能包含中英文、数字、点、下划线或短横线。");
  return key;
}

function id(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("编号无效。");
  return Number(value);
}

export function createWordsWeb(db: DatabaseSync, unit: Unit, practice: Practice) {
  let choices: ReturnType<typeof bookChoices> | undefined;
  function check() {
    if (!wordsEnabled() || practice.closed())
      throw new Error("Words 已停用或宿主已关闭。请在 TUI 用 /aoa:words open 重新打开。");
  }
  function snapshot() {
    check();
    const now = Date.now();
    const { plan, today } = studySnapshot(db, now);
    const book = {
      title: plan.bookTitle,
      revision: bookRevision(),
      choices: (choices ??= bookChoices()),
      used: plan.used,
      limit: plan.limit,
      available: plan.available,
      ...summary(plan.words, now),
      words: plan.words.map((word) => ({ ...word, due: word.fresh ? null : word.due })),
    };
    const spellings = new Map(plan.words.map(({ word }) => [word.toLowerCase(), word]));
    const memory = {
      notes: notes(db),
      today: {
        inside: today.filter((word) => spellings.has(word)).map((word) => spellings.get(word)!),
        outside: today.filter((word) => !spellings.has(word)),
      },
    };
    const round = practice.active();
    const quiz = round && {
      id: round.job,
      session: round.session,
      revision: round.revision,
      sheet: round.sheet,
      question: current(round.sheet, round.quiz),
      answeredQuestions: !round.sheet.whole
        ? parseQuestions(round.quiz)
            .slice(0, round.sheet.index)
            .map(({ number, kind, text }) => ({ number, kind, text }))
        : [],
      wholeQuiz: round.sheet.whole ? round.quiz : undefined,
      gradeId: round.gradeId,
      detached: round.detached,
    };
    const available = db
      .prepare(
        `SELECT id,job_id FROM outbox WHERE app='words' AND kind='quiz'
      AND status='unread' ORDER BY id LIMIT 1`,
      )
      .get();
    const pending = db
      .prepare(
        `SELECT id,kind,status FROM inbox WHERE app='words' AND kind IN ('quiz','grade')
      ORDER BY id DESC LIMIT 1`,
      )
      .get();
    const feedback = db
      .prepare(
        `SELECT o.job_id AS id,o.body,o.created, i.payload FROM outbox o
      JOIN inbox i ON i.id=o.job_id AND i.app='words' WHERE o.app='words' AND o.kind='feedback'
      ORDER BY o.id DESC LIMIT 20`,
      )
      .all()
      .map(({ id, body, created, payload }) => {
        const task = JSON.parse(String(payload));
        const marks = db.prepare("SELECT word,correct FROM marks WHERE job_id=? ORDER BY rowid").all(id);
        return { id, body, created, quiz: task.quiz, answer: task.answer, marks };
      });
    const mistakes = db
      .prepare(
        `SELECT word,last_mistake FROM progress WHERE last_mistake IS NOT NULL
      ORDER BY updated DESC LIMIT 12`,
      )
      .all();
    const settings = timerSettings(db, unit);
    const deletions = db
      .prepare(
        `SELECT id,status,payload FROM inbox WHERE app='words' AND kind='word_delete'
      ORDER BY id DESC LIMIT 10`,
      )
      .all()
      .map(({ id, status, payload }) => ({ id, status, word: JSON.parse(String(payload)).word }));
    const approvals = db
      .prepare(
        `SELECT id,kind,pending_action,created FROM inbox WHERE app='words' AND status='waiting'
      ORDER BY id`,
      )
      .all()
      .map(({ id, kind, pending_action, created }) => {
        let tool = "";
        let input: unknown = null;
        try {
          const parsed = JSON.parse(String(pending_action ?? "{}"));
          tool = typeof parsed.tool === "string" ? parsed.tool : "";
          input = parsed.input ?? null;
        } catch {
          /* ignore malformed pending_action */
        }
        return { id: Number(id), kind: String(kind), tool, input, created: Number(created) };
      });
    const hasTrials = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='trial_rights'").get();
    const trials = hasTrials
      ? db
          .prepare(
            `SELECT planId,word,sense,kind,state,blocked,expires
             FROM trial_rights ORDER BY planId DESC LIMIT 8`,
          )
          .all()
          .map((row) => ({
            planId: Number(row.planId),
            word: String(row.word),
            sense: String(row.sense),
            kind: String(row.kind),
            state: String(row.state),
            blocked: row.blocked == null ? null : String(row.blocked),
            expires: Number(row.expires),
          }))
      : [];
    let permEntries: [string, string][] = [];
    try {
      permEntries = Object.entries(permissions());
    } catch {
      /* minimal test workspace without apps/words/tools/*.md */
    }
    const rules = {
      allow: permEntries.filter(([, value]) => value === "allow").map(([key]) => key),
      ask: permEntries.filter(([, value]) => value === "ask").map(([key]) => key),
      deny: permEntries.filter(([, value]) => value === "deny").map(([key]) => key),
    };
    return {
      book,
      quiz,
      available,
      pending,
      feedback,
      mistakes,
      memory,
      settings,
      ladder: ladder(unit),
      deletions,
      approvals,
      trials,
      rules,
    };
  }
  function act({ action, objectId, args, requestId }: WebAction) {
    check();
    if (action === "start" && objectId === "book") return practice.start(`web:${requestId}`);
    if (action === "open-quiz") {
      practice.open(id(objectId));
      return "练习已打开。";
    }
    if (action === "finish" && practice.finish) {
      const round = practice.active();
      if (!round || round.job !== id(objectId) || round.revision !== args.revision || round.detached)
        throw new Error("题单已更新，请查看最新题目后再退出。");
      if (args.confirm !== true) throw new Error("退出练习前请确认。");
      return practice.finish(round.job, round.revision);
    }
    if (objectId === "settings" && practice.timer) {
      const command = timerCommand(action, args);
      if (command) {
        const result = practice.timer(command);
        if (typeof result === "string") throw new Error(result);
        if (action === "chat-now") return "已安排立即试聊，请暂时留空 TUI 输入框。";
        return "设置已保存。";
      }
    }
    if (action === "save-preference" && objectId === "preferences") {
      const key = preferenceKey(args.key);
      const value = string(args.value, "偏好内容", 300).trim();
      remember(db, key, value);
      return `已保存学习偏好「${key}」。`;
    }
    if (action === "delete-preference") {
      const key = preferenceKey(objectId);
      if (!forgetPreference(db, key)) throw new Error(`找不到学习偏好「${key}」。`);
      return `已删除学习偏好「${key}」。`;
    }
    if (["answer", "skip", "back"].includes(action)) {
      const round = practice.active();
      if (!round || round.job !== id(objectId) || round.revision !== args.revision || round.gradeId)
        throw new Error("题单已更新，请查看最新题目后再作答。");
      const result = practice.editRound(
        round,
        action === "answer"
          ? (sheet) => record(sheet, string(args.answer, "答案"))
          : action === "skip"
            ? skip
            : back,
      );
      if (typeof result === "string") throw new Error(result);
      return result.grade ? `已交卷，批改任务 #${result.grade.job}。` : "答题进度已保存。";
    }
    if (action === "add-word" || action === "switch-book" || action === "delete-word") {
      const revision = string(args.revision, "词表版本", 64);
      checkBookRevision(revision);
      if (action === "add-word" && objectId === "book") {
        const word = string(args.word, "单词", 160);
        const meaning = string(args.meaning, "释义");
        if (/[:：\r\n]/.test(word) || /[\r\n]|(^|\s)#/.test(word + " " + meaning))
          throw new Error("一次只能添加一个词，请去掉换行、注释和单词中的冒号。");
        const entries = parseWords(`${word}: ${meaning}`, "加词");
        addWord(entries[0]);
        return `已保存 ${entries[0].word}。`;
      }
      if (action === "switch-book") {
        if (args.confirm !== true) throw new Error("换词表前请确认替换当前词表。");
        switchBook(objectId);
        return "已切换词表。原有成绩和练习保留。";
      }
      if (action === "delete-word") {
        const result = requestDelete(db, objectId, revision);
        return result.waiting
          ? `删除任务 #${result.id} 等待 TUI 审批，请用 /aoa:approvals 查看。`
          : `已提交删除任务 #${result.id}。`;
      }
    }
    throw new Error("不支持的 Words 操作。");
  }
  return {
    get page() {
      return renderPage();
    },
    snapshot,
    act,
  } satisfies WebApp;
}

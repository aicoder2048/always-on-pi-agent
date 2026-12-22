import { endTrial } from "./words-goals.ts";
import type { DatabaseSync } from "node:sqlite";
import { answerText, startSheet, type Sheet } from "../ui/answer-sheet.ts";
import type { Card } from "../../../channels/tui/cards.ts";
import { enqueue, transaction } from "../../../runtime/db.ts";
import { questionCard, quizCard } from "../ui/learning.ts";
import type { Review } from "./memory.ts";
import type { Task } from "../prompts.ts";

export type Round = {
  job: number;
  session: number;
  quiz: string;
  words: Review[];
  sheet: Sheet;
  gradeId?: number;
  detached: boolean;
  revision: number;
};

export function openRounds(
  db: DatabaseSync,
  selected: () => number | undefined,
  link: (key: string, job: number, session: number) => void,
  submitted: (text: string, id: number) => Card,
  inputOwner: (id?: number) => void,
) {
  function active(): Round | undefined {
    const row = db
      .prepare("SELECT * FROM coach_rounds WHERE status IN ('answering','grading','detached')")
      .get();
    if (!row) return;
    return {
      job: Number(row.quiz_id),
      session: Number(row.session_id),
      quiz: String(row.quiz),
      words: JSON.parse(String(row.words)),
      sheet: JSON.parse(String(row.sheet)),
      gradeId: Number(row.grade_id) || undefined,
      detached: row.status === "detached",
      revision: Number(row.revision),
    };
  }
  function round() {
    const r = active();
    return r && !r.detached && r.session === selected() ? r : undefined;
  }
  function begin(job: number, session: number, body: string, payload: string) {
    const task: Task = JSON.parse(payload);
    if (task.kind !== "quiz") throw new Error("找不到原题单。");
    if (active()) throw new Error("请先完成上一组练习。");
    const sheet = startSheet(body, task.words.length);
    db.prepare(
      `
      INSERT INTO coach_rounds(quiz_id,session_id,quiz,words,sheet,status) VALUES (?,?,?,?,?,'answering')
    `,
    ).run(job, session, body, JSON.stringify(task.words), JSON.stringify(sheet));
    inputOwner(session);
    return { sheet, count: task.words.length };
  }
  function editRound(r: Round, change: (sheet: Sheet) => string | Sheet) {
    if (r.gradeId || r.detached) throw new Error("已交卷，等教练批改完。");
    const sheet = change(r.sheet);
    if (typeof sheet === "string") return sheet;
    const grade = transaction(db, () => {
      const saved = db
        .prepare(
          "UPDATE coach_rounds SET sheet=?, revision=revision+1 WHERE quiz_id=? AND revision=? AND status='answering'",
        )
        .run(JSON.stringify(sheet), r.job, r.revision);
      if (!saved.changes) throw new Error("题单已更新，请查看最新题目后再作答。");
      if (!sheet.done) return;
      const answer = answerText(sheet);
      const job = enqueue(db, { kind: "grade", quizId: r.job, words: r.words, quiz: r.quiz, answer });
      link(`grade:${r.job}`, job, r.session);
      db.prepare("UPDATE coach_rounds SET status='grading',grade_id=? WHERE quiz_id=?").run(job, r.job);
      inputOwner();
      return { answer, job };
    });
    return { sheet, grade };
  }
  let shown: { job: number; revision: number } | undefined;
  function present(r = round()) {
    shown = r && { job: r.job, revision: r.revision };
  }
  function stale(r: Round) {
    if (shown?.job === r.job && shown.revision === r.revision) return;
    present(r);
    const card = r.sheet.whole ? quizCard(r.quiz, r.words.length, r.sheet) : questionCard(r.quiz, r.sheet);
    card.rows.unshift({ text: "题单刚刚更新，请核对当前题目后再输入。", tone: "warning" });
    return card;
  }
  function edit(change: (sheet: Sheet) => string | Sheet): Card | string {
    const r = round();
    if (!r) return "现在没有在答题。用 /aoa:outbox 打开练习题。";
    if (r.gradeId) return "已交卷，等教练批改完。";
    const outdated = stale(r);
    if (outdated) return outdated;
    const result = editRound(r, change);
    if (typeof result === "string") return result;
    const { sheet, grade } = result;
    present();
    if (grade) return submitted(grade.answer, grade.job);
    const note =
      sheet.index > r.sheet.index ? `第 ${sheet.index} 题 · ${sheet.answers[sheet.index - 1]}` : undefined;
    return questionCard(r.quiz, sheet, note);
  }
  function done() {
    const r = round();
    if (!r) return "现在没有在答题。";
    if (!r.gradeId) {
      const outdated = stale(r);
      if (outdated) return outdated;
    }
    return finish(r.job, r.revision);
  }
  function finish(job: number, revision: number): string {
    const r = active();
    if (!r || r.job !== job || r.revision !== revision || r.detached)
      throw new Error("题单已更新，请查看最新题目后再作答。");
    transaction(db, () => {
      const result = db
        .prepare(
          `UPDATE coach_rounds SET status=?, revision=revision+1 WHERE quiz_id=? AND revision=?
          AND status IN ('answering','grading')`,
        )
        .run(r.gradeId ? "detached" : "abandoned", r.job, r.revision);
      if (!result.changes) throw new Error("题单已更新，请查看最新题目后再作答。");
      if (!r.gradeId) {
        inputOwner();
        endTrial(db, r.job, "abandoned");
      }
    });
    return r.gradeId
      ? "已退出。批改完成后，用 /aoa:words open 或 /aoa:outbox 查看结果。"
      : "已退出答题模式。";
  }

  function reconcile() {
    db.exec(`
      UPDATE coach_rounds SET status=CASE
        WHEN (SELECT status FROM inbox WHERE app='words' AND id=grade_id)!='done' THEN 'failed'
        WHEN status='detached' THEN 'hidden'
        ELSE 'completed' END
      WHERE status IN ('grading','detached')
      AND grade_id IN (SELECT id FROM inbox WHERE app='words' AND status IN ('done','failed','cancelled','denied'));
    `);
  }
  return { active, round, begin, edit, editRound, present, done, finish, reconcile };
}

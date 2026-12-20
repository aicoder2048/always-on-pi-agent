/** 逐题作答的答题卡。纯函数，状态由调用方（main.ts 的 round）保存。 */

export type Question = { number: number; kind: string; text: string; hint: string };

export type Sheet = {
  /** 要收几次答案：逐题作答时等于题数；整组作答时为 1 */
  total: number;
  /** 题目行数和本轮词数对不上时，整组只收一次答案，原样交给批改 */
  whole: boolean;
  /** 当前在答第几题，从 0 开始 */
  index: number;
  answers: string[];
  done: boolean;
};

export const SKIPPED = "（跳过）";

/** 解析「题号 | 题型 | 题干 | 提示」格式的题目行，其他行忽略。 */
export function parseQuestions(quiz: string): Question[] {
  return quiz
    .split(/\r?\n/)
    .map((line) => line.split(/[|｜]/).map((s) => s.trim()))
    .filter((parts) => parts.length === 4 && /^\d+[.、]?$/u.test(parts[0]))
    .map(([number, kind, text, hint]) => ({
      number: parseInt(number, 10),
      kind,
      text,
      hint: hint.replace(/^提示[：: ]*/, ""),
    }));
}

/**
 * 解析出的题目行数必须等于本轮词数，才逐题作答。少一行学生就永远答不到那题，
 * 那个词也就批不到，所以对不上时退回整组作答。
 */
export function startSheet(quiz: string, count: number): Sheet {
  const whole = parseQuestions(quiz).length !== count;
  return { total: whole ? 1 : count, whole, index: 0, answers: [], done: false };
}

export function current(sheet: Sheet, quiz: string): Question | undefined {
  return sheet.whole ? undefined : parseQuestions(quiz)[sheet.index];
}

function fill(sheet: Sheet, answer: string): Sheet {
  const answers = [...sheet.answers];
  answers[sheet.index] = answer;
  const index = sheet.index + 1;
  return { ...sheet, answers, index, done: index >= sheet.total };
}

/** 记下当前这题的答案，跳到下一题。答案里的换行压成一行。 */
export function record(sheet: Sheet, text: string): Sheet {
  const answer = text.replace(/\s*\n\s*/g, " ").trim();
  if (!answer) throw new Error("答案不能为空。不会的题用 /skip 跳过。");
  return fill(sheet, answer);
}

export function skip(sheet: Sheet): Sheet {
  return fill(sheet, SKIPPED);
}

/** 回到上一题重答。已经在第一题时返回提示文字。 */
export function back(sheet: Sheet): Sheet | string {
  if (sheet.index === 0) return "已经是第一题了。";
  return { ...sheet, index: sheet.index - 1, done: false };
}

/** 交给批改的答案：逐题作答时按题号逐行；整组作答时原样交上去。 */
export function answerText(sheet: Sheet): string {
  if (sheet.whole) return sheet.answers[0] ?? SKIPPED;
  return Array.from({ length: sheet.total }, (_, i) => `${i + 1}. ${sheet.answers[i] ?? SKIPPED}`).join("\n");
}

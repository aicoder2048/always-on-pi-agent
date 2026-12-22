import { strict as assert } from "node:assert";
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  agentName,
  mainPrompt,
  readModel,
} from "../../../core/config.ts";
import { mainFragment, workerModel, workerName, workerPrompt } from "../config.ts";
import {permissions,allowedTools,skillPaths} from "../tools.ts";
import { openWordsDb as openDb } from "../database/words-db.ts";
import { mail } from "../database/access.ts";
import { markWord, notes, remember, reviews, schedule } from "../database/memory.ts";
import { buildPrompt, render } from "../prompts.ts";
import { addWord, deleteWord, parseWords, readWords } from "../words.ts";

const root = process.cwd();
const chatTemplate = "apps/words/prompts/worker-subagent.chat_task.user.md";

function workspace(t: TestContext) {
  const previous = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-data-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(previous);
    rmSync(dir, { recursive: true });
  });
  for (const folder of ["context/apps/words","core/models","core/prompts","apps/words/models","apps/words/prompts","apps/words/tools"]) mkdirSync(folder,{recursive:true});
}

test("词表认两种冒号、三种逗号，按首次写法合并词组和释义", () => {
  assert.deepEqual(
    parseWords(`
    # 词表
    Look after ：照看, 照料， 照看、照顾、  # 学过
    look AFTER: 关照,照顾
    ice cream: 冰淇淋: 甜品
  `),
    [
      { word: "Look after", meanings: ["照看", "照料", "照顾", "关照"] },
      { word: "ice cream", meanings: ["冰淇淋: 甜品"] },
    ],
  );
});

test("空单词、空释义和缺冒号都指出原来的行号", () => {
  for (const bad of [" :苹果", "apple： , ，、", "apple: # 苹果", "apple"]) {
    assert.throws(() => parseWords(`# 示例\n\n${bad}`, "test.txt"), /test.txt 第 3 行/);
  }
});

test("增删原子替换文件，保留无关行、注释和换行", (t) => {
  workspace(t);
  const path = "context/apps/words/words.txt";
  const original = "# 水果\r\nApple：苹果  # 红色\r\napple: 水果\npear: 梨";
  writeFileSync(path, original);
  const fd = openSync(path, "r");
  t.after(() => closeSync(fd));
  addWord({ word: "APPLE", meanings: ["水果", "红苹果", "红苹果"] });
  assert.equal(readFileSync(fd, "utf8"), original);
  assert.equal(readFileSync(path, "utf8"), original.replace("苹果", "苹果, 红苹果"));
  addWord({ word: "ice cream", meanings: ["冰淇淋"] });
  addWord({ word: "pear", meanings: ["雪梨"] });
  assert.equal(deleteWord("aPple"), true);
  assert.equal(deleteWord("apple"), false);
  assert.deepEqual(readWords(), [
    { word: "pear", meanings: ["梨", "雪梨"] },
    { word: "ice cream", meanings: ["冰淇淋"] },
  ]);
  assert.throws(() => addWord({ word: "berry", meanings: ["莓\ncat: 猫"] }));
});

const builtin =
  "read: deny\nbash: deny\npowershell: deny\nedit: deny\nwrite: deny\ngrep: deny\nfind: ask\nls: allow";
test("模型读取首条有效行，权限只开放 allow 和 ask，漏写的自定义工具禁用", (t) => {
  workspace(t);
  writeFileSync("core/models/main-agent.md", "  # 课堂\n\n openai-codex/gpt-6.3-astra:medium # 主\n后面的忽略");
  assert.equal(readModel(), "openai-codex/gpt-6.3-astra:medium");
  writeFileSync("core/models/main-agent.md", "\nfoo/bar:tiny");
  assert.throws(() => readModel(), /main-agent.md 第 2 行/);
  assert.throws(() => workerModel(), /worker-subagent.md 第 1 行/);
  writeFileSync("apps/words/tools/builtin.md", "# 内置工具\n\n" + builtin + " # 演示");
  writeFileSync("apps/words/tools/custom.md", "delete_word: ask\nmark_word: allow");
  assert.equal(permissions().add_word, "deny");
  assert.deepEqual(allowedTools(), ["find", "ls", "delete_word", "mark_word"]);
});

test("内置权限不能漏写、重复、拼错或多写，拒绝陌生自定义工具", (t) => {
  workspace(t);
  writeFileSync("apps/words/tools/custom.md", "missing: allow");
  for (const text of [
    "",
    builtin + "\nextra: deny",
    builtin + "\nread: deny",
    builtin.replace("ask", "maybe"),
  ]) {
    writeFileSync("apps/words/tools/builtin.md", text);
    assert.throws(permissions, /builtin.md 第 \d+ 行/);
  }
  writeFileSync("apps/words/tools/builtin.md", builtin);
  assert.throws(permissions, /custom.md 第 1 行/);
});

test("逐轮算分钟和天，第五次答对毕业，答错一律回到第零轮", () => {
  for (const unit of ["minute", "day"] as const) {
    const ms = unit === "minute" ? 60_000 : 86_400_000;
    for (const [stage, wait] of [2, 4, 7, 15].entries()) {
      assert.deepEqual(schedule(stage, true, 100, unit), {
        stage: stage + 1,
        due: 100 + wait * ms,
        mastered: false,
      });
    }
    assert.equal(schedule(4, true, 100, unit).mastered, true);
    assert.equal(schedule(4, true, 100, unit).stage, 5);
    for (let stage = 0; stage <= 4; stage++) {
      assert.deepEqual(schedule(stage, false, 100, unit), { stage: 0, due: 100 + ms, mastered: false });
    }
  }
});

test("重新打开数据库保留名字和最近错误，删词后暂不出题，加回时保留进度", (t) => {
  workspace(t);
  writeFileSync("context/apps/words/words.txt", "Apple: 苹果");
  const db = openDb();
  remember(db, "name", "小明");
  assert.equal(reviews(db, 50)[0].due, 50);
  markWord(db, "APPLE", false, "漏了 p", 50, "minute");
  markWord(db, "apple", true, undefined, 100, "minute");
  db.close();
  const reopened = openDb();
  t.after(() => reopened.close());
  assert.equal(notes(reopened).name, "小明");
  deleteWord("Apple");
  assert.deepEqual(reviews(reopened), []);
  addWord({ word: "apple", meanings: ["苹果"] });
  assert.deepEqual(reviews(reopened), [
    {
      word: "apple",
      meanings: ["苹果"],
      stage: 1,
      due: 120100,
      mastered: false,
      last_mistake: "漏了 p",
    },
  ]);
});

test("模板替换只做一遍，未知变量、空值和缺值都报错", () => {
  assert.equal(render("{{name}} {{ answer }}", { name: "小明", answer: "{{quiz}}" }), "小明 {{quiz}}");
  for (const value of ["{{unknown}}", "{{constructor}}", "{{name}}"]) {
    assert.throws(() => render("\n" + value, { name: "" }), /第 2 行/);
  }
});

test("提示词按快照批改，保存最近一份，聊天查实时词表", (t) => {
  workspace(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  writeFileSync("context/apps/words/words.txt", "apple: 苹果, 水果");
  writeFileSync("apps/words/prompts/worker-subagent.quiz.user.md", "{{name}} {{notes}} {{due_words}}");
  writeFileSync("apps/words/prompts/worker-subagent.grade.user.md", "{{quiz}} {{answer}} {{words}}");
  mkdirSync("apps/words/skills/fun", { recursive: true });
  writeFileSync("apps/words/skills/fun/SKILL.md", "编谜语");
  assert.deepEqual(skillPaths(), ["apps/words/skills/fun"]);
  remember(db, "name", "小明");
  remember(db, "likes", "恐龙");
  markWord(db, "apple", false, "少了 p", 0, "minute");
  const words = reviews(db);
  const quiz = buildPrompt(db, 1, { kind: "quiz", words });
  assert.match(quiz, /小明.*恐龙.*apple.*少了 p.*编谜语/s);
  deleteWord("apple");
  const grade = buildPrompt(db, 2, { kind: "grade", words, quiz: "水果？", answer: "aple" });
  assert.equal(grade, "水果？ aple apple: 苹果, 水果");
  assert.match(
    readFileSync("context/apps/words/last-prompt.md", "utf8"),
    /^# 任务编号 2 .*grade.*生成时间.*水果？ aple apple: 苹果, 水果/s,
  );
  copyFileSync(join(root, chatTemplate), chatTemplate);
  const chat = buildPrompt(db, 3, { kind: "chat_task", request: "有什么词？" });
  assert.match(chat, /词表为空.*有什么词？/s);
});

test("大词库聊天保留全册统计和点名的词，单次最多提供 40 词", (t) => {
  workspace(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  const entries = Array.from({ length: 5400 }, (_, i) => `w${i}: 示例`);
  entries.push("zinc: 锌", "ice cream: 冰激凌", "kiwi: 猕猴桃");
  writeFileSync("context/apps/words/words.txt", entries.join("\n"));
  copyFileSync(join(root, chatTemplate), chatTemplate);
  const chat = buildPrompt(db, 1, { kind: "chat_task", request: "帮我查 Zinc、ice cream 和猕猴桃" });
  assert.match(chat, /全册 5403 词.*未学 5403/);
  assert.match(chat, /到期复习 0/);
  for (const word of ["zinc: 锌", "ice cream: 冰激凌", "kiwi: 猕猴桃"]) assert.ok(chat.includes(word));
  assert.equal(chat.split("\n").filter((line) => line.includes(" | 新词 | ")).length, 40);
  assert.ok(Buffer.byteLength(chat) < 8000);
});

test("主动闲聊只传昵称、兴趣和最近三次闲聊，不混入其他笔记或答案", (t) => {
  workspace(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  remember(db, "name", "小夏");
  remember(db, "likes", "恐龙");
  remember(db, "private", "无关笔记");
  writeFileSync("apps/words/prompts/worker-subagent.smalltalk.user.md", "{{agent}} {{name}} {{likes}} {{recent}}");
  for (const body of ["最早", "甲", "乙", "丙"]) mail(db, 1, "smalltalk", body);
  db.exec("UPDATE outbox SET status='read'");
  mail(db, 2, "feedback", "批改内容");
  const prompt = buildPrompt(db, 3, { kind: "smalltalk", source: "timer" });
  assert.equal(prompt, "青鸟 小夏 恐龙 丙\n乙\n甲");
});

test("两位智能体的名字只在 config.ts 定义，提示词和界面代码都用占位符或常量", () => {
  const files = ["core/prompts","apps/words/prompts","apps/news/prompts","extensions","runtime","just"].flatMap((dir) =>
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && (dir.endsWith("prompts") || entry.name.endsWith(".ts")))
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((path) => path !== join("extensions", "config.ts")),
  );
  for (const path of files) {
    const text = readFileSync(path, "utf8");
    for (const name of [agentName, workerName]) assert.ok(!text.includes(name), `${path} 写死了「${name}」`);
  }
  const template = readFileSync("core/prompts/main-agent.system.md", "utf8");
  const main = mainPrompt(template, "小夏", { prompts: [mainFragment("小夏")], tools: true });
  assert.doesNotMatch(mainPrompt(template, "小夏"), /words|news|单词|教练|豆芽|<!--/i);
  const worker = workerPrompt(readFileSync("apps/words/prompts/worker-subagent.system.md", "utf8"));
  assert.match(main, new RegExp(`你叫「${agentName}」`));
  assert.match(main, /学生昵称.*小夏/);
  assert.doesNotMatch(main, /爸爸|Daddy|主人/);
  assert.match(main, new RegExp(`搭档是单词教练${workerName}`));
  assert.match(worker, new RegExp(`你是单词教练${workerName}`));
  assert.match(main, new RegExp(`收到「${workerName}回复」时`));
  for (const text of [main, worker]) assert.doesNotMatch(text, /\{(智能体|教练|学生)名字\}/);
  for (const text of [main, worker]) assert.doesNotMatch(text, /10\s*[到\-–]\s*14\s*岁/);
});

test("chat_task 也从模板文件渲染，改措辞不用改代码", (t) => {
  workspace(t);
  const db = openDb(":memory:");
  t.after(() => db.close());
  writeFileSync("context/apps/words/words.txt", "apple: 苹果\nwalk: 走");
  const task = { kind: "chat_task", request: "我学了多少？" } as const;
  assert.throws(() => buildPrompt(db, 1, task), /worker-subagent\.chat_task\.user\.md.*打不开文件/);
  writeFileSync(chatTemplate, "共{{total}}词，未学{{fresh}}，到期{{due}}\n{{scope}}\n{{words}}\n问：{{request}}");
  const prompt = buildPrompt(db, 2, task);
  assert.match(prompt, /^共2词，未学2，到期0\n以下是完整词表。\napple: 苹果 \| 新词 .*\n问：我学了多少？$/s);
  writeFileSync(chatTemplate, "\n{{请求}}");
  assert.throws(() => buildPrompt(db, 3, task), /chat_task\.user\.md 第 2 行：变量「请求」没有值/);
});

test("系统提示词的占位符和用户模板一样严格：拼错就报错，只替换一遍", () => {
  assert.throws(
    () => mainPrompt("你好{学生名字}\n我是{智能体名称}", "小夏"),
    /main-agent\.system\.md 第 2 行：变量「智能体名称」没有值/,
  );
  assert.throws(() => workerPrompt("\n\n{学生名字}"), /worker-subagent\.system\.md 第 3 行：变量「学生名字」没有值/);
  assert.equal(mainPrompt("{学生名字}", "{教练名字}", { tools: true }), "{教练名字}");
  assert.equal(mainPrompt("{学生名字}", undefined, { tools: true }), "这位同学");
  assert.equal(
    mainPrompt("甲\n<!-- Apps -->\n乙", "小夏", { prompts: ["$& {学生名字}"], tools: true }),
    "甲\n$& {学生名字}\n乙",
  );
  assert.match(mainPrompt("没有留位置"), /^没有留位置\n当前没有可调用的工具/);
  const plain = 'JSON 示例 {"a": 1}，变量 {name} 和 {{now}} 都不算占位符';
  assert.equal(workerPrompt(plain), plain);
});

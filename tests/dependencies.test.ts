import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import { openDb, enqueue, claim } from "../runtime/db.ts";
import { authorize } from "../runtime/permissions.ts";
import { scopedDatabase } from "../runtime/storage.ts";
import { queries } from "../apps/words/database/queries.ts";
import { claim as claimWords } from "../apps/words/database/access.ts";
import { notes, remember } from "../apps/words/database/memory.ts";

const contract = "runtime/app-api.ts";
/** 契约转出的数据库函数，名字以 app-api.ts 为准。只有各应用的 database/ 目录可以用。 */
const databaseNames = new Set<string>();
ts.forEachChild(ts.createSourceFile(contract, readFileSync(contract, "utf8"), ts.ScriptTarget.Latest), (node) => {
  if (!ts.isExportDeclaration(node) || node.isTypeOnly || !node.exportClause || !ts.isNamedExports(node.exportClause)) return;
  if (!/\/(db|storage)\.ts$/.test((node.moduleSpecifier as ts.StringLiteral).text)) return;
  for (const { name, isTypeOnly } of node.exportClause.elements) if (!isTypeOnly) databaseNames.add(name.text);
});

function violations(path: string, source: string) {
  const app = /^apps\/([^/]+)\//.exec(path)?.[1];
  const business = app && !path.startsWith("apps/" + app + "/database/");
  const errors: string[] = [];
  /** 仅类型引用也算。宿主用拼出来的路径加载应用，代码里不该出现任何应用路径。 */
  function check(target: string, typeOnly = false) {
    const ref = target.startsWith(".") ? normalize(join(dirname(path), target)) : target;
    if (app ? target.startsWith(".") && !ref.startsWith("apps/" + app + "/") && ref !== contract : ref.startsWith("apps/"))
      errors.push(ref);
    if (business && !typeOnly && /^(node:)?sqlite$/.test(ref)) errors.push(ref);
    return ref;
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
        const typeOnly = ts.isImportDeclaration(node) ? !!clause?.isTypeOnly : node.isTypeOnly;
        const ref = check(node.moduleSpecifier.text, typeOnly);
        const names = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause;
        // 契约文件带着宿主代码，宿主反过来引用它会成环。
        if (!app && ref === contract && !typeOnly) errors.push("宿主只能引用契约的类型");
        if (business && ref === contract && !typeOnly) {
          if (!names || !("elements" in names)) errors.push("契约须逐个写明引用的名字");
          else
            for (const { name, propertyName, isTypeOnly } of names.elements)
              if (!isTypeOnly && databaseNames.has((propertyName ?? name).text)) errors.push((propertyName ?? name).text);
        }
      }
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
      check(node.argument.literal.text);
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      const arg = node.arguments[0];
      if (
        (fn.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(fn) && fn.text === "require")) &&
        arg &&
        ts.isStringLiteralLike(arg)
      )
        check(arg.text);
      if (business && ts.isPropertyAccessExpression(fn) && fn.name.text === "prepare") errors.push("SQL");
    }
    if (ts.isStringLiteralLike(node)) {
      if (app && node.text.startsWith("context/apps/") && !node.text.startsWith("context/apps/" + app + "/"))
        errors.push(node.text);
      if (
        /^context\/(reports|words\.txt|\.audio|last-prompt\.md)(\/|$)/.test(node.text) &&
        !["apps/words/preflight.ts", "apps/words/database/access.ts", "apps/news/database/start.ts"].includes(
          path,
        )
      )
        errors.push(node.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest));
  return errors;
}

test("检查器认得出各种越界写法", () => {
  const cases: [path: string, source: string, count: number][] = [
    ["apps/news/page.ts", `import "../words/index.ts"; import("node:sqlite"); db.prepare("DELETE"); read("context/apps/words/words.txt")`, 4],
    ["runtime/main.ts", 'export * from "../apps/news/index.ts"', 1],
    ["runtime/main.ts", 'import type { id } from "../apps/news/index.ts"', 1],
    ["runtime/main.ts", 'type News = typeof import("../apps/news/index.ts")', 1],
    ["runtime/main.ts", 'await import("../apps/news/index.ts")', 1],
    ["runtime/main.ts", 'import { openDb } from "./app-api.ts"', 1],
    ["runtime/main.ts", 'import type { AppHost } from "./app-api.ts"', 0],
    ["apps/news/page.ts", 'import type { Host } from "../../runtime/bridge.ts"', 1],
    ["apps/news/page.ts", 'import { agentName } from "../../core/config.ts"', 1],
    ["apps/news/page.ts", 'import { agentName, type Job } from "../../runtime/app-api.ts"', 0],
    ["apps/news/page.ts", 'import { transaction as t } from "../../runtime/app-api.ts"', 1],
    ["apps/news/page.ts", 'import * as host from "../../runtime/app-api.ts"', 1],
    ["apps/news/database/page.ts", 'import { transaction } from "../../../runtime/app-api.ts"', 0],
  ];
  for (const [path, source, count] of cases) assert.equal(violations(path, source).length, count, source);
});

test("宿主不引用应用，应用只经契约引用宿主，业务层不执行 SQL", () => {
  const found: Record<string, string[]> = {};
  for (const root of ["core", "runtime", "extensions", "channels", "services", "just", "apps"]) {
    for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
      const path = join(file.parentPath, file.name);
      if (!file.isFile() || !path.endsWith(".ts") || /^apps\/.*\/(tests|just)\//.test(path)) continue;
      // 归雁工作台是独立进程，不用宿主的数据库。它的 prepare() 是普通方法，不是 SQL。其余几条照查。
      const separate = path.startsWith("apps/wildgoose/workbench/");
      const errors = violations(path, readFileSync(path, "utf8")).filter((error) => !(separate && error === "SQL"));
      if (errors.length) found[path] = errors;
    }
  }
  assert.deepEqual(found, {});
});

// 宿主里还剩多少处写死的应用标识。逐阶段减少，减少后要同步改小这里，不许新增。
// 清单与去向见 docs/specs/app-decoupling.md 第 6 节。
const named: Record<string, number> = {
  "channels/telegram/index.ts": 8, // 旧库升级 · 早期通知表改名
  "core/goals.ts": 2, // 旧库升级 · 授权列的历史默认值、反馈回填
  "runtime/db.ts": 7, // 旧库升级 · 归属回填
  "runtime/migrate.ts": 1, // 旧库升级 · 题单归属
};

function hostFiles() {
  return ["core", "runtime", "channels", "services", "extensions"].flatMap((root) =>
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile() && file.name !== "README.md")
      .map((file) => join(file.parentPath, file.name)),
  );
}

test("宿主写死的应用标识只减不增", () => {
  const found: Record<string, number> = {};
  for (const path of hostFiles()) {
    const count = readFileSync(path, "utf8").match(/(?<![A-Za-z])(?:words|news)|Words|News/g)?.length;
    if (count) found[path] = count;
  }
  assert.deepEqual(found, Object.fromEntries(Object.entries(named).sort()));
});

test("写入授权时逐项写明应用、动作和范围，不落到旧列的默认值上", () => {
  const files = readdirSync("apps", { recursive: true, withFileTypes: true })
    .map((file) => join(file.parentPath, file.name))
    .filter((path) => path.endsWith(".ts") && !/\/(tests|just)\//.test(path));
  const writes = [...hostFiles(), ...files].flatMap((path) =>
    [...readFileSync(path, "utf8").matchAll(/INTO\s+goal_grants\b\s*(\([^)]*\))?/gi)].map((match) => ({
      path,
      columns: match[1] ?? "",
    })),
  );
  assert.equal(writes.length, 2);
  for (const { path, columns } of writes)
    for (const column of ["app", "action", "scope"]) assert.match(columns, new RegExp(`\\b${column}\\b`), path);
});

test("伪造的应用句柄、未登记任务、其他应用的记忆和过期审批均不可用", (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const news = scopedDatabase(db, "news");
  assert.throws(() => queries.payload(news as never, 1), /不属于/);
  assert.throws(() => queries.payload({ app: "words" }, 1), /不属于/);
  db.exec("INSERT INTO notes VALUES('news.topic','private',1,'news')");
  assert.equal(notes(db)["news.topic"], undefined);
  assert.throws(() => remember(db, "news.topic", "changed"));
  assert.equal(db.prepare("SELECT value FROM notes").get()?.value, "private");
  enqueue(db, "words", { kind: "unknown" }, 1);
  assert.equal(claimWords(db), undefined);
  const id = enqueue(db, "words", { kind: "chat_task" }, 1);
  const action = { tool: "delete_word", input: { word: "apple" } };
  db.prepare("UPDATE inbox SET grants=? WHERE id=?").run(JSON.stringify([action]), id);
  const job = claim(db, "words", "chat_task")!;
  const check = (app: string, attempt: number, input = action) =>
    authorize(db, app, id, attempt, "chat_task", input, "ask");
  assert.equal(check("words", job.attempts), "allow");
  assert.equal(check("news", job.attempts), "deny");
  assert.equal(check("words", job.attempts + 1), "deny");
  assert.equal(check("words", job.attempts, { ...action, input: { word: "walk" } }), "ask");
  db.prepare("UPDATE inbox SET status='cancelled' WHERE id=?").run(id);
  assert.equal(check("words", job.attempts), "deny");
});

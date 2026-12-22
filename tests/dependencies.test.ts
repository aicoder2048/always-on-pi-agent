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

function violations(path: string, source: string) {
  const app = /^apps\/([^/]+)\//.exec(path)?.[1];
  const business = app && !path.startsWith("apps/" + app + "/database/");
  const errors: string[] = [];
  function check(target: string, dynamic = false) {
    const ref = target.startsWith(".") ? normalize(join(dirname(path), target)) : target;
    const other = /^apps\/([^/]+)/.exec(ref)?.[1];
    if (other && (app ? app !== other : !dynamic)) errors.push(ref);
    if (business && /^(node:sqlite|sqlite|runtime\/(storage|db)\.ts)$/.test(ref)) errors.push(ref);
  }
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      if (
        clause?.isTypeOnly ||
        (!clause?.name &&
          named &&
          ts.isNamedImports(named) &&
          named.elements.length &&
          named.elements.every((e) => e.isTypeOnly))
      )
        return;
      if (ts.isStringLiteral(node.moduleSpecifier)) check(node.moduleSpecifier.text);
    }
    if (
      ts.isExportDeclaration(node) &&
      !node.isTypeOnly &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      check(node.moduleSpecifier.text);
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      const arg = node.arguments[0];
      if (
        (fn.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(fn) && fn.text === "require")) &&
        arg &&
        ts.isStringLiteralLike(arg)
      )
        check(arg.text, fn.kind === ts.SyntaxKind.ImportKeyword);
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

test("生产依赖不跨应用，公共入口不静态装载应用，业务层不执行 SQL", () => {
  assert.equal(
    violations(
      "apps/news/page.ts",
      `import "../words/index.ts"; import("node:sqlite"); db.prepare("DELETE"); read("context/apps/words/words.txt")`,
    ).length,
    4,
  );
  assert.equal(violations("runtime/main.ts", 'export * from "../apps/news/index.ts"').length, 1);
  for (const root of ["core", "runtime", "extensions", "channels", "services", "apps"]) {
    for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
      const path = join(file.parentPath, file.name);
      if (!file.isFile() || !path.endsWith(".ts") || /\/(tests|just)\//.test(path)) continue;
      assert.deepEqual(violations(path, readFileSync(path, "utf8")), [], path);
    }
  }
});

// 宿主里还剩多少处写死的应用标识。逐阶段减少，减少后要同步改小这里，不许新增。
// 清单与去向见 docs/specs/app-decoupling.md 第 6 节。
const named: Record<string, number> = {
  "channels/telegram/index.ts": 8,
  "channels/tui/command-editor.ts": 2,
  "channels/tui/views.ts": 7,
  "core/agent.ts": 16,
  "core/config.ts": 11,
  "core/goals.ts": 2, // 旧库升级 · 授权列的历史默认值、反馈回填
  "core/identity.ts": 2,
  "core/notes.ts": 2,
  "core/prompts/main-agent.system.md": 1,
  "runtime/bridge.ts": 1,
  "runtime/db.ts": 7, // 旧库升级 · 归属回填
  "runtime/heartbeat.ts": 8,
  "runtime/host.ts": 76,
  "runtime/migrate.ts": 1,
  "runtime/registry.ts": 4,
  "runtime/session-host.ts": 51,
  "runtime/telegram-router.ts": 7,
  "runtime/telegram.ts": 4,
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

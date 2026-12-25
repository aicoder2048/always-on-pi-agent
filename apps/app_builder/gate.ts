import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import ts from "typescript";

// 判断一份代码在手机上装要不要先授权。scan.ts 只列给人看，这里决定放不放行，所以按语法树查，没见过的模块一律不放行。
// 防误伤，防不住刻意隐藏的代码。

const files = "读写电脑上的文件";
const programs = "运行其他程序";
const database = "绕过宿主直接打开数据库";
const environment = "读环境变量或控制进程";
const dynamic = "运行时才决定执行什么代码";
const approvals = "自己批准或授权";

const modules = new Map(Object.entries({
  fs: files, "fs/promises": files, child_process: programs, cluster: programs, worker_threads: programs,
  sqlite: database, process: environment, vm: dynamic, module: dynamic, repl: dynamic, inspector: dynamic,
}));
const safeModules = new Set(["assert", "assert/strict", "buffer", "crypto", "events", "path", "string_decoder", "timers", "timers/promises", "url", "util"]);
const safePackages = /^(?:typebox(?:\/.+)?|cron-parser)$/;
/** 契约里能碰到应用以外东西的函数。 */
const contract = new Map(Object.entries({
  readText: files, migrateFiles: files, invoke: programs, openDb: database,
  authorize: approvals, decideApproval: approvals, decideGoal: approvals, addGrant: approvals,
}));
const names = new Map(Object.entries({
  eval: dynamic, Function: dynamic, require: dynamic, module: dynamic, WebAssembly: dynamic, globalThis: dynamic, global: dynamic,
  process: environment,
}));
const members = new Map(Object.entries({ constructor: dynamic, __proto__: dynamic, getBuiltinModule: dynamic }));
const safeProcess = new Set(["cwd", "platform", "hrtime", "uptime", "nextTick"]);
/** 能碰到其他应用和会话的能力。 */
const strong = new Map(Object.entries({ authorization: "请求平台授权", apps: "安装和更换其他应用", sessions: "操作任何聊天会话" }));

/** 只是内容、不会被当作程序运行的文件。 */
const data = /(?:\.(?:md|txt|json|jsonl|csv|tsv|ya?ml|html|css|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|mp3|wav|m4a)|(?:^|\/)(?:\.gitignore|LICENSE))$/i;

/** 写着哪些工具不用再问用户的文件。 */
const permissions = /(?:^|\/)tools\/.*\.md$/i;

type Finding = { what: string; place: string };

function imported(from: string, path: string, names: readonly string[] | undefined): string[] {
  if (from.startsWith(".")) {
    const target = normalize(join(dirname(path), from));
    if (target === normalize("../../runtime/app-api.ts"))
      return names ? names.flatMap((name) => contract.get(name) ?? []) : ["引用了宿主的全部接口"];
    if (target.startsWith("..")) return ["引用了应用以外的代码"];
    return /^tests\//.test(target) ? ["正式代码引用了测试代码"] : [];
  }
  const bare = from.replace(/^node:/, "");
  const risky = modules.get(bare);
  if (risky) return [risky];
  if (safeModules.has(bare) || safePackages.test(from)) return [];
  if (from === "@earendil-works/pi-coding-agent" && names?.every((name) => name === "defineTool")) return [];
  return ["引用了没见过的模块 " + from];
}

function check(path: string, source: string): Finding[] {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found: Finding[] = [];
  const add = (node: ts.Node, what: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    found.push({ what, place: `${path}:${line + 1}` });
  };
  function visit(node: ts.Node) {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
      if (ts.isImportDeclaration(node) ? clause?.isTypeOnly : node.isTypeOnly) return;
      const bindings = ts.isImportDeclaration(node) ? clause?.namedBindings : node.exportClause;
      const listed =
        bindings && !clause?.name && "elements" in bindings
          ? [...bindings.elements].filter(({ isTypeOnly }) => !isTypeOnly).map(({ name, propertyName }) => (propertyName ?? name).text)
          : undefined;
      for (const what of imported((node.moduleSpecifier as ts.StringLiteral).text, path, listed)) add(node, what);
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) add(node, dynamic);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node, dynamic);
    if (ts.isMetaProperty(node) && ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === "resolve") add(node, dynamic);
    const key =
      ts.isPropertyAccessExpression(node) ? node.name
      : ts.isElementAccessExpression(node) ? node.argumentExpression
      : ts.isBindingElement(node) ? (node.propertyName ?? node.name)
      : undefined;
    const member = key && (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && members.get(key.text);
    if (member && !(ts.isElementAccessExpression(node) && ts.isIdentifier(key))) add(node, member);
    const name = ts.isIdentifier(node) && names.get(node.text);
    if (name) {
      const { parent } = node;
      const label =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node);
      const harmless = node.text === "process" && ts.isPropertyAccessExpression(parent) && safeProcess.has(parent.name.text);
      if (!label && !harmless) add(node, name);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

function sources(app: string): string[] {
  if (!existsSync(app)) return [];
  return readdirSync(app, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(app, join(entry.parentPath, entry.name)))
    .filter((path) => !path.startsWith("tests/"));
}

const capabilities = (app: string): string[] =>
  existsSync(join(app, "app.json")) ? JSON.parse(readFileSync(join(app, "app.json"), "utf8")).capabilities ?? [] : [];

/**
 * 有风险的写法。有的话，在手机上装要先授权。`next` 和 `before` 都是应用目录。
 * 和装着的一字不差的文件不算。有风险的文件只要改过就算，因为旧的导入也能有新的危险用法。
 */
export function localOnly(next: string, before?: string): string[] {
  const reasons = new Map<string, string[]>();
  for (const path of sources(next)) {
    if (lstatSync(join(next, path)).isSymbolicLink()) {
      reasons.set("指向别处的链接", [...(reasons.get("指向别处的链接") ?? []), path]);
      continue;
    }
    const bytes = readFileSync(join(next, path));
    if (before && existsSync(join(before, path)) && readFileSync(join(before, path)).equals(bytes)) continue;
    const source = bytes.toString("utf8");
    const found = permissions.test(path) ? [{ what: approvals, place: path }] : /\.[cm]?[jt]sx?$/.test(path) ? check(path, source) : data.test(path) ? [] : [{ what: "看不懂的文件，可能是别的语言写的程序", place: path }];
    for (const { what, place } of found) reasons.set(what, [...(reasons.get(what) ?? []), place]);
  }
  const old = before ? capabilities(before) : [];
  return [
    ...capabilities(next).filter((name) => strong.has(name) && !old.includes(name)).map((name) => `${strong.get(name)}（能力 ${name}）`),
    ...[...reasons].map(([what, places]) => `${what}（${places.slice(0, 3).join("、")}${places.length > 3 ? ` 等 ${places.length} 处` : ""}）`),
  ];
}

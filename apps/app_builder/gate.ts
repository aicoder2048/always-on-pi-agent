import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import ts from "typescript";

// 判断一份代码能不能在手机上装。scan.ts 只列给人看，这里决定放不放行，所以按语法树查，没见过的模块一律不放行。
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
const strong = new Map(Object.entries({ apps: "安装和更换其他应用", sessions: "操作任何聊天会话" }));

type Finding = { what: string; place: string; code: string };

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
  const text = source.split("\n");
  const found: Finding[] = [];
  const add = (node: ts.Node, what: string) => {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    found.push({ what, place: `${path}:${line + 1}`, code: text[line].trim() });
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

function findings(app: string): Finding[] {
  if (!existsSync(app)) return [];
  return readdirSync(app, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    const path = relative(app, join(entry.parentPath, entry.name));
    if (!entry.isFile() || path.startsWith("tests/") || !/\.[cm]?[jt]sx?$/.test(path)) return [];
    return check(path, readFileSync(join(app, path), "utf8"));
  });
}

const capabilities = (app: string): string[] =>
  existsSync(join(app, "app.json")) ? JSON.parse(readFileSync(join(app, "app.json"), "utf8")).capabilities ?? [] : [];

/** 要回电脑装的原因，没有就能在手机上装。只算 `next` 比 `before` 多出来的，两者都是应用目录。 */
export function localOnly(next: string, before?: string): string[] {
  const known = new Map<string, number>();
  const key = ({ what, code }: Finding) => what + "\n" + code;
  for (const item of before ? findings(before) : []) known.set(key(item), (known.get(key(item)) ?? 0) + 1);
  const reasons = new Map<string, string[]>();
  for (const item of findings(next)) {
    const left = known.get(key(item)) ?? 0;
    if (left) known.set(key(item), left - 1);
    else reasons.set(item.what, [...(reasons.get(item.what) ?? []), item.place]);
  }
  const old = before ? capabilities(before) : [];
  return [
    ...capabilities(next).filter((name) => strong.has(name) && !old.includes(name)).map((name) => `${strong.get(name)}（能力 ${name}）`),
    ...[...reasons].map(([what, places]) => `${what}（${places.slice(0, 3).join("、")}${places.length > 3 ? ` 等 ${places.length} 处` : ""}）`),
  ];
}

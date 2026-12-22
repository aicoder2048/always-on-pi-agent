import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { openWordsDb as openDb } from "../apps/words/database/words-db.ts";

import { checkIdentityChoice, inspectIdentity, openIdentity } from "../core/identity.ts";

const memory = "context/memory.db";
const profile = "context/identity.md";

function workspace(t: TestContext) {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-identity-"));
  process.chdir(dir);
  t.after(() => {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
}

function child(code: string) {
  const module = new URL("../core/identity.ts", import.meta.url).href;
  return spawnSync(process.execPath, [
    "--input-type=module", "-e",
    `import { openIdentity } from "${module}"; import { DatabaseSync } from "node:sqlite"; ${code}`,
  ], { encoding: "utf8" });
}

test("只读检查不创建文件，全新工作区需确认创建，各自获得独立身份", (t) => {
  workspace(t);
  assert.equal(inspectIdentity(), "create");
  assert.throws(() => checkIdentityChoice(""), /AOA_IDENTITY=create/);
  assert.equal(existsSync("context"), false);
  assert.throws(() => openIdentity("adopt"), /AOA_IDENTITY=create/);
  assert.equal(existsSync(memory), false);
  const first = openIdentity("create");
  assert.equal(first.identity.origin, "created");
  first.close();
  renameSync("context", "previous");
  const second = openIdentity("create");
  assert.notEqual(first.identity.agentId, second.identity.agentId);
  second.close();
});

test("V1 数据备份确认后登记，保留未读、历史和进度。修改名字不改变身份", (t) => {
  workspace(t);
  mkdirSync("context/sessions", { recursive: true });
  const db = openDb();
  db.exec(`
    INSERT INTO notes(key,value,updated,app) VALUES ('name','同学',1,'core');
    INSERT INTO progress(word,due,updated) VALUES ('launch',10,5);
    INSERT INTO inbox(id,kind,payload,status,created,updated) VALUES (42,'quiz','{}','done',0,1);
    INSERT INTO outbox VALUES(6,42,'quiz','原题','unread',2,'words');
  `);
  db.close();
  assert.equal(inspectIdentity(), "adopt");
  assert.throws(() => openIdentity("create"), /备份.*AOA_IDENTITY=adopt/);
  assert.equal(existsSync(profile), false);
  const first = openIdentity("adopt");
  assert.equal(first.identity.origin, "adopted-v1");
  assert.equal(first.db.prepare("SELECT value FROM notes").get()?.value, "同学");
  assert.equal(first.db.prepare("SELECT due FROM progress WHERE word='launch'").get()?.due, 10);
  assert.equal(first.db.prepare("SELECT body FROM outbox WHERE job_id=42 AND status='unread'").get()?.body, "原题");
  first.close();
  writeFileSync(profile, first.identity.document.replace("# 青鸟", "# 白鹭"));
  const next = openIdentity("");
  assert.equal(next.identity.name, "白鹭");
  assert.notEqual(next.identity.version, first.identity.version);
  assert.equal(next.identity.agentId, first.identity.agentId);
  assert.equal(next.identity.registeredAt, first.identity.registeredAt);
  next.close();
  writeFileSync(profile, "# 白鹭");
  assert.throws(() => openIdentity(""), /使命/);
});

test("宿主独占调度，Worker 和只读检查仍可进入。关闭后另一进程读回同一个编号", (t) => {
  workspace(t);
  const first = openIdentity("create");
  assert.equal(inspectIdentity(), "ready");
  const other = child('openIdentity("create")');
  assert.notEqual(other.status, 0);
  assert.match(other.stderr, /工作区已被占用/);
  const worker = openDb();
  worker.exec("INSERT INTO notes VALUES ('likes','昆虫',1,'words')");
  worker.close();
  first.close();
  const next = child('console.log(openIdentity("").identity.agentId)');
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stdout.trim(), first.identity.agentId);
});

for (const committed of [false, true]) {
  test(`登记提交${committed ? "后" : "前"}进程中断，保留本地编辑且只登记一次`, (t) => {
    workspace(t);
    const interrupted = child(`
      const exec = DatabaseSync.prototype.exec;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === "COMMIT" && this.prepare("SELECT 1 FROM sqlite_schema WHERE name='agent_identity'").get()) {
          console.log(this.prepare("SELECT agent_id FROM agent_identity").get().agent_id);
          if (${committed}) exec.call(this,sql);
          process.exit(77);
        }
        return exec.call(this,sql);
      };
      openIdentity("create");
    `);
    assert.equal(interrupted.status, 77, interrupted.stderr);
    assert.equal(inspectIdentity(), committed ? "ready" : "resume");
    if (!committed) assert.throws(() => openIdentity(""), /AOA_IDENTITY=resume/);
    writeFileSync(profile, readFileSync(profile, "utf8") + "\n保留这条编辑。");
    const next = openIdentity("resume");
    assert.match(next.identity.document, /保留这条编辑/);
    assert.equal(next.identity.origin, "created");
    if (committed) assert.equal(next.identity.agentId, interrupted.stdout.trim());
    assert.equal(next.db.prepare("SELECT count(*) n FROM identity_events").get()?.n, 1);
    next.close();
  });
}

for (const sql of [
  "DELETE FROM agent_identity",
  "UPDATE agent_identity SET agent_id='00000000-0000-4000-8000-000000000000'",
  "DELETE FROM identity_schema",
  "UPDATE identity_schema SET version=3",
  "DROP TABLE agent_identity",
]) {
  test(`拒绝自动修复身份，${sql}`, (t) => {
    workspace(t);
    const first = openIdentity("create");
    first.db.exec(sql);
    first.close();
    assert.throws(() => inspectIdentity(), /恢复/);
    assert.throws(() => openIdentity("create"), /恢复/);
    const db = new DatabaseSync(memory, { readOnly: true });
    assert.equal(db.prepare("SELECT agent_id FROM identity_events").get()?.agent_id, first.identity.agentId);
    db.close();
  });
}

test("数据库与身份文档不配套或只剩会话时，不补建缺失文件", (t) => {
  workspace(t);
  openIdentity("create").close();
  renameSync(memory, "backup.db");
  assert.throws(() => openIdentity("resume"), /恢复/);
  assert.equal(existsSync(memory), false);
  renameSync(profile, "backup.md");
  mkdirSync("context/sessions");
  assert.throws(() => openIdentity("create"), /恢复/);
  renameSync("backup.db", memory);
  assert.throws(() => openIdentity("resume"), /恢复/);
  assert.equal(existsSync(profile), false);
});

test("首次启动前选好词库或写好应用配置不算残留历史，应用留下的记录仍会拦住新建", (t) => {
  workspace(t);
  for (const app of ["words", "garden"]) mkdirSync("context/apps/" + app, { recursive: true });
  writeFileSync("context/apps/words/words.txt", "apple: 苹果");
  writeFileSync("context/apps/garden/settings.json", "{}");
  assert.equal(inspectIdentity(), "create");
  for (const path of ["news/reports", "garden/photos"]) {
    mkdirSync("context/apps/" + path, { recursive: true });
    assert.throws(() => inspectIdentity(), /缺少.*memory\.db.*仍有本地记录/);
    rmSync("context/apps/" + path, { recursive: true });
  }
  writeFileSync("context/apps/words/last-prompt.md", "旧提示");
  assert.throws(() => inspectIdentity(), /仍有本地记录/);
});

test("无法识别的数据库拒绝登记并提示恢复", (t) => {
  workspace(t);
  mkdirSync("context");
  writeFileSync(memory, "not a database");
  assert.throws(() => openIdentity("adopt"), /恢复/);
  assert.equal(readFileSync(memory, "utf8"), "not a database");
  assert.equal(existsSync(profile), false);
});

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../runtime/db.ts";
import {
  addEvidence,
  addGoal,
  addGrant,
  goalGrantActive,
  goalsCommand,
  history,
  installGoals,
  registerGoalApp,
  type GoalApp,
} from "../core/goals.ts";

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "goal-boundary-"));
  const file = join(root, "memory.db");
  let db = openDb(file);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true });
  });
  installGoals(db, "bird");
  return {
    get db() {
      return db;
    },
    command: (args: string) => goalsCommand(db, args),
    restart() {
      db.close();
      db = openDb(file);
      installGoals(db, "bird");
    },
  };
}

const now = Date.UTC(2026, 11, 21);
const grant = { goal: 1, ref: 1, expires: now + 60000, calls: 3, scope: "hn#3", revoked: null };
const news = {
  action: "research",
  grants: () => [grant],
  details: () => undefined,
};

/** 宿主不认识的示例应用，只用公开接口申请授权、保存反馈、提出子目标。 */
function garden(db: ReturnType<typeof openDb>, name = "garden") {
  const changes: string[] = [];
  const hooks: GoalApp = {
    change: (goal, action) => changes.push(`${action} G${goal}`),
    details: (goal) => `${name} 照看 G${goal}`,
    grant: {
      usage: "天数",
      run(goal, [days, ...extra]) {
        if (!/^[1-9]$/.test(days ?? "") || extra.length) throw new Error("天数填 1 到 9");
        const expires = Date.now() + Number(days) * 86400000;
        addGrant(db, { goal, app: name, action: "water", scope: "balcony", expires, calls: 1 });
      },
    },
    feedback: {
      usage: "G1 观察",
      run([goal, ...text]) {
        const id = addEvidence(db, name, Number(goal.slice(1)), text.join(" "));
        return `E${id} 已保存`;
      },
    },
    evidence: {
      summary: () => "观察",
      actions: ["plan"],
      history: (id) => `${name} 的 E${id}`,
      run(action, id) {
        if (action !== "plan") return "用法 plan";
        const child = addGoal(db, "少浇水", "active", `根据 E${id}`, id, 1);
        return `已提出 G${child}`;
      },
    },
  };
  return { changes, attach: (to = db) => registerGoalApp(to, name, ((db = to), hooks)) };
}

test("示例应用自行解析授权与反馈，按编号找回所属应用并提出子目标", async (t) => {
  const h = workspace(t);
  await h.command("new 种花");
  garden(h.db).attach();
  garden(h.db, "pond").attach();
  assert.match(await h.command(""), /grant G1 garden 天数.*feedback pond G1 观察/s);
  await assert.rejects(h.command("grant G1 garden 99"), /1 到 9/);
  assert.match(await h.command("grant G1 garden 3"), /garden 照看 G1/);
  await assert.rejects(h.command("grant G1 garden 3"), /revoke G1 garden/);
  await h.command("grant G1 pond 3");
  assert.deepEqual(
    h.db
      .prepare("SELECT app,action,scope FROM goal_grants ORDER BY id")
      .all()
      .map((row) => Object.values(row).join()),
    ["garden,water,balcony", "pond,water,balcony"],
  );
  assert.equal(await h.command("feedback garden G1 叶子黄了"), "E1 已保存");
  assert.equal(await h.command("feedback pond G1 水浑了"), "E2 已保存");
  assert.equal(await h.command("plan E1"), "已提出 G2");
  assert.match(await h.command("G2"), /内部试验 · 父目标 G1 · E1 · 少浇水.*智能体提出/s);
  assert.equal(history(h.db, "E2"), "pond 的 E2");
  assert.match(history(h.db, ""), /E2 · G1 · pond · 观察\nE1 · G1 · garden · 观察.*设定长期目标/s);
  h.restart();
  garden(h.db, "pond").attach();
  await assert.rejects(h.command("plan E1"), /garden 未启用/);
  assert.match(history(h.db, "E1"), /garden.*未启用.*叶子黄了/s);
  assert.match(history(h.db, ""), /E1 · G1 · garden · 未启用/);
  await assert.rejects(h.command("plan E9"), /找不到 E9/);
  assert.throws(() => history(h.db, "E9"), /找不到 E9/);
  assert.match(history(h.db, "G1"), /E1 · G1 · garden · 未启用/);
  assert.throws(() => history(h.db, "G1 E1"), /用法/);
});

test("反馈只能挂在进行中的长期目标上，修订只能接着本应用同一目标的反馈", async (t) => {
  const h = workspace(t);
  await h.command("new 种花");
  await h.command("new 养鱼");
  const first = addEvidence(h.db, "garden", 1, "叶子黄了");
  assert.throws(() => addEvidence(h.db, "pond", 1, "改写", first), /修订/);
  assert.throws(() => addEvidence(h.db, "garden", 2, "改写", first), /修订/);
  assert.equal(addEvidence(h.db, "garden", 1, "其实是晒伤", first), 2);
  const child = addGoal(h.db, "少浇水", "active", "根据 E1", first, 1);
  assert.throws(() => addEvidence(h.db, "garden", child, "x"), /长期目标/);
  await h.command("cancel G2 confirm");
  assert.throws(() => addEvidence(h.db, "garden", 2, "x"), /长期目标/);
  assert.throws(() => addEvidence(h.db, "garden", 9, "x"), /找不到 G9/);
});

test("未启用的应用不能获得授权，旧写法给出新写法，不留下任何记录", async (t) => {
  const h = workspace(t);
  await h.command("new 种花");
  const grants = () => h.db.prepare("SELECT count(*) n FROM goal_grants").get()?.n;
  await assert.rejects(h.command("grant G1 words 7 3"), /words 未启用/);
  await assert.rejects(h.command("grant G1 garden 3"), /没有登记应用 garden/);
  await assert.rejects(h.command("grant G1 7 3"), /请写明应用.*没有已启用的应用/s);
  await assert.rejects(h.command("feedback words G1 1 launch 猜的"), /words 未启用/);
  garden(h.db).attach();
  registerGoalApp(h.db, "news", { ...news, change: () => {} });
  await assert.rejects(h.command("grant G1 7 3"), /请写明应用.*\/aoa:bot goal grant G1 garden 天数/s);
  await assert.rejects(h.command("grant G1 news 7 3"), /news 不接受授权/);
  await assert.rejects(h.command("feedback G1 1 launch 猜的"), /请写明应用.*feedback garden G1 观察/s);
  await assert.rejects(h.command("feedback news x"), /news 不接受反馈/);
  assert.equal(h.db.prepare("SELECT count(*) n FROM goal_grants WHERE app!='news'").get()?.n, 0);
  await h.command("grant G1 garden 3");
  assert.equal(grants(), 2);
  await assert.rejects(h.command("revoke G1"), /请写明应用.*revoke G1 garden.*revoke G1 news/s);
  await h.command("pause G1");
  await assert.rejects(h.command("grant G1 garden 3"), /请先启用长期目标/);
});

test("应用停用或移走后仍可撤权，拼错的应用名不会被当成撤权", async (t) => {
  const h = workspace(t);
  await h.command("new 种花");
  garden(h.db).attach();
  await h.command("grant G1 garden 3");
  h.restart();
  assert.match(await h.command("G1"), /Garden.water · 等待启用/);
  await assert.rejects(h.command("revoke G1 gardn"), /没有登记应用 gardn/);
  assert.match(await h.command("revoke G1 garden"), /已撤回/);
  await assert.rejects(h.command("revoke G1 garden"), /没有可撤回的 garden 授权/);
  const again = garden(h.db);
  again.attach();
  assert.deepEqual(again.changes, ["revoke G1"]);
  const row = h.db.prepare("SELECT id,expires FROM goal_grants").get()!;
  assert.equal(goalGrantActive(h.db, "garden", "water", Number(row.id), "balcony", Date.now()), false);
});

test("同一目标下的授权逐项绑定应用、操作、来源和期限，离线撤权后不能借旧授权", async (t) => {
  const h = workspace(t);
  await h.command("new 阅读");
  garden(h.db).attach();
  await h.command("grant G1 garden 7");
  const watering = Number(h.db.prepare("SELECT id FROM goal_grants").get()!.id);
  registerGoalApp(h.db, "news", { ...news, change: () => {} });
  const active = () => goalGrantActive(h.db, "news", "research", 1, grant.scope, now);
  assert.ok(active());
  assert.equal(goalGrantActive(h.db, "garden", "research", 1, grant.scope, now), false);
  assert.equal(goalGrantActive(h.db, "news", "write", 1, grant.scope, now), false);
  assert.equal(goalGrantActive(h.db, "news", "research", 1, "rss#3", now), false);
  assert.equal(goalGrantActive(h.db, "news", "research", 1, grant.scope, grant.expires), false);
  h.restart();
  await h.command("pause G1");
  assert.equal(active(), false);
  await h.command("resume G1");
  assert.ok(active());
  await h.command("revoke G1 news");
  assert.match(history(h.db, ""), /撤回 news/);
  assert.equal(active(), false);
  h.restart();
  const changes: string[] = [];
  const attach = () =>
    registerGoalApp(h.db, "news", {
      ...news,
      change: (goal, action) => changes.push(`${action} G${goal}`),
    });
  attach();
  h.restart();
  attach();
  assert.deepEqual(changes, ["pause G1", "resume G1", "revoke G1"]);
  assert.equal(active(), false);
  assert.ok(goalGrantActive(h.db, "garden", "water", watering, "balcony", Date.now()));
});

test("首次升级时应用缺席，撤权先于导入。恢复中途失败，重启后重新核对且只提交一次", async (t) => {
  const h = workspace(t);
  await h.command("new 阅读");
  await h.command("revoke G1 news");
  h.db.exec("CREATE TABLE delivery_log(action TEXT)");
  const attach = (fail: boolean) =>
    registerGoalApp(h.db, "news", {
      ...news,
      change(_goal, action) {
        h.db.prepare("INSERT INTO delivery_log VALUES(?)").run(action);
        if (fail) throw new Error("中断");
      },
    });
  assert.throws(() => attach(true), /中断/);
  h.restart();
  attach(false);
  h.restart();
  attach(false);
  assert.deepEqual(
    h.db
      .prepare("SELECT action FROM delivery_log")
      .all()
      .map((row) => row.action),
    ["revoke"],
  );
  assert.equal(goalGrantActive(h.db, "news", "research", 1, grant.scope, now), false);
});

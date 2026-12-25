import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as mail from "../apps/mail/index.ts";
import type { TelegramMessagePayload } from "../channels/telegram/index.ts";
import { authorizations } from "../runtime/authorization.ts";
import { capabilities, openApp } from "../runtime/capabilities.ts";
import { openDb } from "../runtime/db.ts";
import { codeAt, setSecret } from "../runtime/otp.ts";
import { connectTelegram } from "../runtime/telegram.ts";

const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const code = (offset = 0) => codeAt(secret, Math.floor(Date.now() / 30000) + offset);
const button = (card: TelegramMessagePayload, text: string) => {
  const data = card.reply_markup?.inline_keyboard.flat().find(b => b.text === text)?.callback_data;
  assert.ok(data, card.text);
  return data;
};

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: 2000000000000 });
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "aoa-authorization-"));
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const db = openDb(":memory:");
  process.chdir(dir);
  process.env.TELEGRAM_BOT_TOKEN = "123:stub";
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await channel.close();
    db.close();
    if (!token) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = token;
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  });
  const host = openApp(db, { ...mail, id: "mail", version: 1,
    capabilities: ["storage", "authorization", "jobs", "telegram", "web", "mail", "tools", "model"],
    channels: ["telegram"] }, controller.signal);
  const { api } = host;
  const account = "owner@gmail.com";
  const addr = { address: account, provider: "gmail", generation: "first", sending: true, status: "ok" };
  api.put("accounts", JSON.stringify([addr]));
  api.put("messages", JSON.stringify(["8", "9", "10", "11"].map(id => ({
    id, account, subject: "Hello " + id, body: "Thanks", reference: "<m" + id + "@test.org>",
    to: "reply" + id + "@test.org", from: "Alice", thread: id, remote: id,
  }))));
  const logs: unknown[] = [];
  const controls = { missing: "", unknown: false, revoke: false, acknowledge: true, accepted: true };
  t.mock.method(childProcess, "execFileSync", (_: unknown, args: string[]) => {
    const service = args[args.indexOf("-s") + 1];
    if (controls.missing && service.endsWith(controls.missing)) throw Error("sensitive-diagnostic");
    return service.endsWith(".send") ? "private-send-key" : "private-read-key";
  });
  const sent: TelegramMessagePayload[] = [];
  const deletions: object[] = [];
  const posts: string[] = [];
  let next = 0;
  const updates: object[] = [];
  function enable(value: boolean) {
    host.web!.act({ action: "permission", objectId: account, requestId: "test", args: { enable: value } });
  }
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.startsWith("https://api.telegram.org/")) {
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/getUpdates")) return Response.json({ ok: true, result: updates.splice(0) });
      if (url.endsWith("/deleteMessage")) deletions.push(body);
      if (url.endsWith("/sendMessage") || url.endsWith("/editMessageText")) {
        sent.push(body);
        return Response.json({ ok: true, result: controls.acknowledge ? { message_id: sent.length } : true });
      }
      return Response.json({ ok: true, result: true });
    }
    if (url.endsWith("/userinfo")) {
      if (controls.revoke) { enable(false); enable(true); }
      return Response.json({ email: account });
    }
    if (!url.endsWith("/messages/send")) throw Error("unanticipated provider");
    posts.push(Buffer.from(JSON.parse(String(init.body)).raw, "base64url").toString());
    if (controls.unknown) throw Error("sensitive-diagnostic");
    return Response.json(controls.accepted ? { id: "accepted" } : {});
  });
  writeFileSync("channels.json", JSON.stringify({ telegram: { chatIds: ["7", "8"], interestChatId: "7", notify: true } }));
  const connect = () => connectTelegram(db, {
    receivers: [host.telegram!], apps: ["mail"], warn: text => logs.push(text),
    classifier: async input => { logs.push(input.text); return { kind: "chat" }; },
    remote: { submit(_binding, _key, text) { logs.push(text); return 1; }, finished: () => false, result: () => "" },
  }, { AOA_CHANNELS: "channels.json", AOA_TELEGRAM_MENU: "off" });
  let channel = connect();
  async function poll() {
    const before = sent.length;
    channel.poll();
    await channel.idle();
    assert.doesNotMatch(channel.status(), /轮询或投递失败/);
    return sent[before];
  }
  await poll();
  const say = async (text: string, replyTo?: number, user = 7, messageId?: number) => {
    updates.push({ update_id: ++next, message: { text, message_id: messageId ?? 1000 + next,
      from: { id: user, is_bot: false }, chat: { type: "private", id: user },
      ...(replyTo && { reply_to_message: { message_id: replyTo } }) } });
    return poll();
  };
  const click = async (card: TelegramMessagePayload, text = "授权发送", messageId = sent.indexOf(card) + 1, user = 7) => {
    updates.push({ update_id: ++next, callback_query: {
      id: "cb" + next, data: button(card, text), from: { id: user, is_bot: false },
      message: { message_id: messageId, chat: { type: "private", id: user } } } });
    return poll();
  };
  async function prompt(id = "8") {
    const card = await say("/mail reply " + id + " One reply");
    const req = await click(card);
    assert.match(req.text, /邮件发送授权.*One reply.*回复/s);
    return { card, req, id: sent.indexOf(req) + 1 };
  }
  const restart = async () => { await channel.close(); channel = connect(); };
  return { host, db, api, logs, controls, sent, deletions, posts, enable, say, click, prompt, restart };
}

test("旧绑定只接受已送达提示的回复。授权只消费一次，验证码不进应用、模型、回执和审计", async t => {
  const x = await fixture(t);
  const secretPath = "context/apps/app_builder/code.json";
  setSecret(secret, 0);
  const { card, id } = await x.prompt();
  assert.match((await x.click(card)).text, /失效/);
  const digits = code();
  await x.say(digits);
  await x.say("/mail edit 8 " + digits);
  await x.say(digits, id, 8);
  await x.say(digits, id + 99);
  assert.equal(x.posts.length, 0);
  const result = await x.say(digits, id, 7, 500);
  assert.match(result.text, /服务商已接受.*reply8@test.org.*Re: Hello 8.*发送时间/s);
  await x.say(digits, id, 7, 500);
  await x.say(digits, id);
  assert.equal(x.posts.length, 1);
  assert.match(x.posts[0], /From: owner@gmail.com\r\nTo: reply8@test.org/);
  assert.ok(x.posts[0].endsWith(Buffer.from("One reply").toString("base64")));
  assert.ok(x.deletions.length >= 4);
  const second = await x.prompt("9");
  assert.match((await x.say(digits, second.id)).text, /用过了/);
  assert.equal(x.posts.length, 1);
  assert.equal(JSON.parse(readFileSync(secretPath, "utf8")).used, Math.floor(Date.now() / 30000));
  const audit = ["app_records", "telegram_events", "telegram_pending_intents", "telegram_intent_audit", "authorization_audit"]
    .map(name => x.db.prepare("SELECT * FROM " + name).all());
  assert.doesNotMatch(JSON.stringify([audit, x.sent, x.logs, x.host.web!.snapshot()]), new RegExp([digits, secret, "private-send-key", "private-read-key"].join("|")));
  assert.deepEqual(x.logs, []);
});

for (const action of ["取消", "编辑", "重新预览", "撤权", "过期", "失去凭据", "更换账号", "正文", "收件人", "附件", "权限在 OAuth 期间变化", "重启"]) {
  test("授权期间" + action + "后，正确验证码也不能投递", async t => {
    const x = await fixture(t);
    setSecret(secret, 0);
    const { req, id } = await x.prompt();
    const drafts = JSON.parse(x.api.get("drafts")!);
    if (action === "取消") assert.match((await x.click(req, "取消发送")).text, /已取消发送.*保留/);
    if (action === "编辑") await x.say("/mail reply 8 Edited");
    if (action === "重新预览") await x.say("/mail confirm 8");
    if (action === "撤权") { x.enable(false); x.enable(true); }
    if (action === "过期") t.mock.timers.tick(120001);
    if (action === "失去凭据") x.controls.missing = "send";
    if (action === "权限在 OAuth 期间变化") x.controls.revoke = true;
    if (action === "重启") await x.restart();
    if (action === "更换账号") {
      const accounts = JSON.parse(x.api.get("accounts")!);
      accounts[0].generation = "new";
      x.api.put("accounts", JSON.stringify(accounts));
    }
    if (action === "正文" || action === "收件人" || action === "附件") {
      Object.assign(drafts[0], action === "正文" ? { body: "Changed" } : action === "收件人" ? { to: "other@test.org" } : { attachments: ["one"] });
      x.api.put("drafts", JSON.stringify(drafts));
    }
    assert.match((await x.say(code(), id)).text, /失效|过期|已处理/);
    assert.deepEqual(x.posts, []);
  });
}

test("并发授权按原提示隔离。错误和过期码不投递，连续请求受限", async t => {
  const x = await fixture(t);
  setSecret(secret, 0);
  const a = await x.prompt();
  const b = await x.prompt("9");
  assert.match((await x.say("111999", a.id)).text, /验证码不对/);
  assert.match((await x.say(code(), b.id)).text, /已发送/);
  assert.match(x.posts[0], /To: reply9@test.org/);
  const c = await x.prompt("10");
  assert.match((await x.say(code(-3), c.id)).text, /验证码不对/);
  assert.match((await x.click(await x.say("/mail confirm 8"))).text, /上限/);
  assert.equal(x.posts.length, 1);
});

test("验证不可用、缺收信凭据、预览未送达、伪造或跨应用请求均拒绝", async t => {
  const x = await fixture(t);
  const card = () => x.say("/mail reply 8 Hello");
  assert.match((await x.click(await card())).text, /未绑定/);
  setSecret(secret, 0);
  x.controls.missing = "read";
  assert.match((await x.click(await card())).text, /收信凭据/);
  x.controls.missing = "";
  x.controls.acknowledge = false;
  assert.match((await x.click(await card())).text, /失效/);
  assert.throws(() => x.api.authorization!.request({ action: "apps.install", name: "a", code: "b", digest: "c", risks: [] }));
  const scope = capabilities(x.db, { id: "other", version: 1, capabilities: ["authorization", "telegram", "storage", "apps", "jobs"], channels: ["telegram"] }, new AbortController().signal);
  assert.equal(scope.authorization, undefined);
  assert.match(authorizations(x.db).begin({ binding: "telegram:123:7", manager: true, chat: "7", callbackId: "c", data: "", key: "k", messageId: 1 }, { verified: true }).body, /不可用/);
  assert.deepEqual(x.posts, []);
});

for (const result of ["unknown", "malformed"] as const) {
  test("服务商结果 " + result + " 不报告成功，不会重发", async t => {
    const x = await fixture(t);
    setSecret(secret, 0);
    x.controls.unknown = result === "unknown";
    x.controls.accepted = false;
    const { id } = await x.prompt();
    assert.match((await x.say(code(), id)).text, /不确定.*不会自动重发/);
    await x.restart();
    const page = await x.say("/mail confirm 8");
    assert.match(page.text, /核对已发送邮箱/);
    assert.doesNotMatch(JSON.stringify(page), /授权发送/);
    assert.equal(x.posts.length, 1);
  });
}

test("应用不能跨动作申请授权，不能通过普通任务伪造有风险安装的批准", async t => {
  const x = await fixture(t);
  const builder = capabilities(x.db, {
    id: "app_builder", version: 1, capabilities: ["jobs", "apps", "telegram", "authorization"],
    channels: ["telegram"], tasks: { install: () => "" },
  }, new AbortController().signal);
  assert.throws(() => builder.authorization!.request({ action: "mail.send", token: "fake" }), /无权/);
  assert.throws(() => builder.submit("install", JSON.stringify({ code: "000000000000", approved: ["network"] })), /授权/);
  assert.equal(x.db.prepare("SELECT count(*) n FROM inbox WHERE kind='install'").get()!.n, 0);
});

test("即使应用记录被复原，平台仍阻止同一封原信再次投递", async t => {
  const x = await fixture(t);
  setSecret(secret, 0);
  const { id } = await x.prompt();
  const before = x.api.get("drafts")!;
  await x.say(code(), id);
  assert.equal(x.posts.length, 1);
  x.db.exec("DELETE FROM app_records WHERE app='mail' AND key LIKE 'attempt:%'");
  x.api.put("drafts", before);
  const card = await x.say("/mail confirm 8");
  assert.match((await x.click(card)).text, /失效/);
  assert.equal(x.posts.length, 1);
});

test("含额外收件人或附件的草稿列出投递范围且拒绝授权", async t => {
  const x = await fixture(t);
  await x.say("/mail reply 8 Only this reply");
  const drafts = JSON.parse(x.api.get("drafts")!);
  Object.assign(drafts[0], { cc: ["copy@test.org"], bcc: ["hidden@test.org"], attachments: [{ name: "test.txt" }] });
  x.api.put("drafts", JSON.stringify(drafts));
  const card = await x.say("/mail confirm 8");
  assert.match(card.text, /copy@test.org.*hidden@test.org.*test.txt.*Only this reply/s);
  assert.doesNotMatch(JSON.stringify(card), /授权发送/);
});

test("损坏的验证器记录不会放行，不会覆盖原文件", async t => {
  const x = await fixture(t);
  setSecret(secret, 0);
  const { id } = await x.prompt();
  const path = "context/apps/app_builder/code.json";
  const broken = JSON.stringify({ secret, wrong: 0, until: 0 });
  writeFileSync(path, broken);
  assert.match((await x.say(code(), id)).text, /不可用.*未发送/);
  assert.equal(readFileSync(path, "utf8"), broken);
  assert.deepEqual(x.posts, []);
});

test("普通订单号不会被当作验证码删除，夹带六位数字的内容仍不交给模型", async t => {
  const x = await fixture(t);
  await x.say("我的订单号是 654321");
  assert.deepEqual(x.deletions, []);
  assert.deepEqual(x.logs, []);
  await x.say("654321");
  assert.equal(x.deletions.length, 1);
});

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import tls from "node:tls";
import { test, type TestContext } from "node:test";
import { scan } from "../apps/app_builder/scan.ts";
import { codeAt } from "../runtime/otp.ts";
import { workspace } from "./host-fixture.ts";

const account = "owner@example.org";
const recipient = "recipient@example.net";
const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const state = "context/apps/app_builder/code.json";

test("生成的信使代码只能通过平台访问邮箱，不直接联网、读文件或执行命令", () => {
  const directAccess = [...scan("apps/mail")].filter(([name]) => !name.startsWith("测试里"));
  assert.deepEqual(directAccess, []);
});

async function fixture(t: TestContext, kind = "gmail") {
  const c = workspace(t, {
    AOA_MAIL: "on", AOA_APP_BUILDER: "off", AOA_WORDS: "off", AOA_TELEGRAM: "on",
    AOA_TELEGRAM_CHAT: "on", TELEGRAM_BOT_TOKEN: "123:stub",
  }, {});
  mkdirSync("context/apps/app_builder", { recursive: true });
  writeFileSync(state, JSON.stringify({ secret, used: 0, wrong: 1, until: 0 }), { mode: 0o600 });
  writeFileSync("context/channels.json", JSON.stringify({ telegram: { chatIds: ["7", "8"], interestChatId: "7", notify: true } }));
  const calls: string[] = [];
  const provider: { handshake?: () => Promise<unknown>; unknown?: boolean } = {};
  const deleted: number[] = [];
  const classified: string[] = [];
  const cards: { id: number; text: string; buttons: { text: string; callback_data: string }[] }[] = [];
  const fetchStub = globalThis.fetch;
  c.classify.reply = text => { classified.push(text); return ""; };
  t.mock.method(childProcess, "execFileSync", (_: string, args: string[]) => {
    const service = args[args.indexOf("-s") + 1];
    assert.ok(["aoa.mail." + kind + ".read", "aoa.mail." + kind + ".send"].includes(service));
    assert.ok(args.includes(account));
    return service.endsWith(".send") ? "stubSendKey123" : "stubReadKey123";
  });
  t.mock.method(tls, "connect", ({ host }: { host: string }) => {
    assert.equal(kind, "qq");
    assert.equal(host, "smtp.qq.com");
    return {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("220 ready\r\n250 OK\r\n334 user\r\n334 code\r\n235 OK\r\n250 sender\r\n250 recipient\r\n354 data\r\n250 OK\r\n");
      },
      write(line: string) {
        if (line.startsWith("RCPT")) assert.equal(line, "RCPT TO:<" + recipient + ">\r\n");
        if (line.startsWith("From:")) calls.push(line);
      },
      destroy() {},
    };
  });
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://graph.microsoft.com/")) {
      assert.equal(kind, "outlook");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer stubSendKey123");
      if (url.includes("?$select=")) return Response.json({ mail: account });
      assert.ok(url.endsWith("/sendMail"));
      calls.push(Buffer.from(String(init?.body), "base64").toString());
      return new Response(null, { status: 202 });
    }
    if (url.endsWith("/userinfo") || url.endsWith("/messages/send")) {
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer stubSendKey123");
      if (url.startsWith("https://graph.microsoft.com/")) {
      assert.equal(kind, "outlook");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer stubSendKey123");
      if (url.includes("?$select=")) return Response.json({ mail: account });
      assert.ok(url.endsWith("/sendMail"));
      calls.push(Buffer.from(String(init?.body), "base64").toString());
      return new Response(null, { status: 202 });
    }
    if (url.endsWith("/userinfo")) {
        await provider.handshake?.();
        return Response.json({ email: account });
      }
      calls.push(Buffer.from(JSON.parse(String(init?.body)).raw, "base64url").toString());
      if (provider.unknown) throw new Error("stubSendKey123");
      return Response.json({ id: "accepted" });
    }
    if (url.startsWith("https://api.telegram.org/")) {
      const body = JSON.parse(String(init?.body));
      if (url.endsWith("/deleteMessage")) deleted.push(body.message_id);
      if (/\/(sendMessage|editMessageText)$/.test(url)) {
        const id = body.message_id ?? 1000 + cards.length;
        cards.push({ id, text: body.text, buttons: body.reply_markup?.inline_keyboard?.flat() ?? [] });
        return Response.json({ ok: true, result: { ...body, message_id: id, chat: { id: 7, type: "private" }, from: { id: 123, is_bot: true } } });
      }
    }
    return fetchStub(input, init);
  });
  const host = await c.boot();
  assert.equal(host.down(), false, c.notices.join("\n"));
  await c.until(() => assert.ok(c.menus.length));
  let web = await host.browser("mail");
  await web.act("connect", "new", { address: account, provider: kind }, "connect");
  await web.act("permission", account, { enable: true }, "enable");
  c.db.prepare("INSERT OR REPLACE INTO app_records VALUES ('mail','messages',?)").run(JSON.stringify([
    { id: "57", remote: "x", account, to: recipient, from: recipient, subject: "Hello", body: "Hi",
      thread: "thread", reference: "<a@example.net>" },
  ]));
  let update = 0;
  async function receive(payload: object) {
    const polls = c.polled();
    c.updates.push({ update_id: ++update, ...payload });
    await c.until(() => assert.ok(c.polled() >= polls + 2));
  }
  const chat = (id: number) => ({ chat: { id, type: "private" }, from: { id, is_bot: false } });
  const message = (text: string, reply?: number, id = 7, message_id = update + 1) =>
    receive({ message: { ...chat(id), message_id, text, ...(reply && { reply_to_message: {
      message_id: reply, chat: {id, type: "private"}, from: { id: 123, is_bot: true }, text: cards.findLast(c => c.id === reply)?.text,
    } }) } });
  function press(card: typeof cards[number], name: string, id = 7) {
    const button = card.buttons.find(b => b.text.includes(name));
    assert.ok(button, card.text);
    return receive({ callback_query: { id: String(update + 1), data: button.callback_data, from: chat(id).from,
      message: { message_id: card.id, text: card.text, chat: chat(id).chat, from: { id: 123, is_bot: true } } } });
  }
  async function authorize() {
    await message("/mail reply 57 Only this reply");
    const card = cards.at(-1)!;
    for (const part of [account, recipient, "Re: Hello", "Only this reply"]) assert.ok(card.text.includes(part), card.text);
    await press(card, "授权发送", 8);
    await press(card, "授权发送");
    const prompt = cards.at(-1)!;
    assert.match(prompt.text, /回复.*(验证码|动态码|验证器)|(?:验证码|动态码).*回复/s);
    assert.ok(prompt.text.includes(recipient));
    assert.ok(prompt.text.includes("Re: Hello"));
    assert.equal(calls.length, 0);
    return { card, prompt };
  }
  async function checkPrivacy(code: string) {
    const tables = c.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
    const records = tables.flatMap(({ name }) => c.db.prepare('SELECT * FROM "' + name + '"').all());
    const visible = JSON.stringify([records, cards, classified, c.log, c.requests, c.notices, await web.state()]);
    assert.ok(!new RegExp('(?<![0-9])' + code + '(?![0-9])').test(visible), "验证码泄漏");
    for (const value of [secret, "stubSendKey123", "stubReadKey123"]) assert.ok(!visible.includes(value), "凭据泄漏");
  }
  async function restart() {
    await host.close();
    const polls = c.polled();
    const next = await c.boot();
    web = await next.browser("mail");
    await c.until(() => assert.ok(c.polled() > polls));
  }
  return { authorize, web, calls, deleted, message, press, cards, checkPrivacy, provider, restart };
}

test("完整宿主在应用生成器停用时复用原绑定，只接受管理员对指定提示的回复", async t => {
  const x = await fixture(t);
  const { card, prompt } = await x.authorize();
  const step = Math.floor(Date.now() / 30000);
  const code = codeAt(secret, step);
  await x.press(card, "授权发送");
  await x.message(code, prompt.id, 8);
  await x.message(code);
  await x.message(code, prompt.id + 200);
  assert.equal(x.calls.length, 0);
  assert.equal(JSON.parse(readFileSync(state, "utf8")).used, 0);
  await x.message(code, prompt.id, 7, 90);
  assert.equal(x.calls.length, 1);
  assert.ok(x.calls[0].includes("To: " + recipient + "\r\n"));
  assert.ok(x.calls[0].endsWith(Buffer.from("Only this reply").toString("base64")));
  assert.match(x.cards.at(-1)!.text, /已发送|已提交/);
  assert.ok(x.deleted.includes(90));
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), { secret, used: step, wrong: 0, until: 0 });
  await x.message(code, prompt.id, 7, 90);
  await x.message(code, prompt.id, 7, 91);
  assert.equal(x.calls.length, 1);
  await x.checkPrivacy(code);
});

test("网页关闭再开启逐次发信后，旧提示不能触发投递", async t => {
  const x = await fixture(t);
  const { prompt } = await x.authorize();
  await x.web.act("permission", account, { enable: false }, "off");
  await x.web.act("permission", account, { enable: true }, "on");
  const code = codeAt(secret, Math.floor(Date.now() / 30000));
  await x.message(code, prompt.id);
  assert.equal(x.calls.length, 0);
  await x.checkPrivacy(code);
});

test("OAuth 核对身份时撤权阻止实际投递", async t => {
  const x = await fixture(t);
  const { prompt } = await x.authorize();
  let revoked = false;
  x.provider.handshake = async () => {
    await x.web.act("permission", account, { enable: false }, "off");
    revoked = true;
  };
  await x.message(codeAt(secret, Math.floor(Date.now() / 30000)), prompt.id);
  assert.ok(revoked);
  assert.equal(x.calls.length, 0);
});

test("服务商超时时保留投递锁，宿主重启后也不能再发", async t => {
  const x = await fixture(t);
  const { prompt } = await x.authorize();
  x.provider.unknown = true;
  const code = codeAt(secret, Math.floor(Date.now() / 30000));
  await x.message(code, prompt.id);
  assert.match(x.cards.at(-1)!.text, /不确定.*核对/);
  await x.restart();
  await x.message(code, prompt.id);
  await x.message("/mail confirm 57");
  assert.match(x.cards.at(-1)!.text, /核对已发送/);
  assert.ok(!x.cards.at(-1)!.buttons.some(b => b.text.includes("授权发送")));
  assert.equal(x.calls.length, 1);
  await x.checkPrivacy(code);
});

for (const stop of ["取消发送", "宿主重启"]) {
  test(stop + "后对旧提示的回复不能发信或进入聊天", async t => {
    const x = await fixture(t);
    const { prompt } = await x.authorize();
    if (stop === "宿主重启") await x.restart();
    else {
      await x.press(prompt, "取消");
      assert.match(x.cards.at(-1)!.text, /取消.*草稿/);
    }
    const code = codeAt(secret, Math.floor(Date.now() / 30000));
    await x.message(code, prompt.id);
    assert.equal(x.calls.length, 0);
    assert.equal(JSON.parse(readFileSync(state, "utf8")).used, 0);
    await x.checkPrivacy(code);
  });
}

for (const kind of ["qq", "outlook"]) {
  test(kind + " 使用独立发信凭据并在模拟服务商确认后报告发送", async t => {
    const x = await fixture(t, kind);
    const { prompt } = await x.authorize();
    const code = codeAt(secret, Math.floor(Date.now() / 30000));
    await x.message(code, prompt.id);
    assert.equal(x.calls.length, 1);
    assert.ok(x.calls[0].includes("To: " + recipient + "\r\n"));
    assert.match(x.cards.at(-1)!.text, /已发送.*服务商已接受/);
    await x.checkPrivacy(code);
  });
}

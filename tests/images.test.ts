import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { photoForm } from "../channels/telegram/images.ts";
import { terminalImages } from "../channels/tui/images.ts";
import { workspace } from "./host-fixture.ts";

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const png = Buffer.from(data, "base64");
const image = { type: "image", data, mimeType: "image/png" } as const;

test("Pi 附图、粘贴和显式路径进入各自的一轮，重启后可按话题查看原图", async t => {
  const c = workspace(t);
  c.model.input.push("image");
  const h = await c.boot();
  const clip = join(tmpdir(), "pi-clipboard-" + randomUUID() + ".png");
  t.after(() => rmSync(clip, { force: true }));
  writeFileSync(clip, png);
  writeFileSync("my file.png", png);
  c.replies.push("文本", "第一张", "第二张", "第三张");
  h.input("先说一句");
  h.input("第一问", [image]);
  h.input(clip + " 第二问");
  await h.command("image", 'add "my file.png" 第三问');
  await c.until(() => assert.equal(c.count("sm_events WHERE status='completed'"), 4));
  const turns = c.requests.map(request => JSON.stringify(request.messages.at(-1)));
  assert.doesNotMatch(turns[0], /image_url/);
  for (const [i, question] of ["第一问", "第二问", "第三问"].entries()) {
    assert.ok(turns[i + 1].includes(question));
    assert.ok(turns[i + 1].includes("data:image/png;base64," + data));
    assert.equal(c.requests[i + 1].tools?.length ?? 0, 0);
  }
  const audit = JSON.stringify(c.db.prepare("SELECT * FROM last_prompts").all());
  assert.doesNotMatch(c.log.join("") + audit, /iVBORw0KG|my file|pi-clipboard/);
  assert.match(await h.command("image", "list"), /#3.*#2.*#1/);
  await h.close();
  const h2 = await c.boot();
  const capabilities = getCapabilities();
  t.after(() => setCapabilities(capabilities));
  setCapabilities({ ...capabilities, images: "iterm2" });
  assert.match(await h2.command("image", "show"), /收起/);
  setCapabilities({ ...capabilities, images: null });
  await h2.command("image", "show");
  const file = c.notices.at(-1)!.split("已保存到 ")[1];
  assert.match(file, /aoa-image-.*image.png$/);
  t.after(() => rmSync(dirname(file), { recursive: true, force: true }));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(file), png);
  await h2.command("bot", "thread new 另一个话题");
  assert.match(await h2.command("image", "show 1"), /找不到/);
});

const screenshot = "Library/Application Support/CleanShot/media/media_Example123/CleanShot 2026-12-23 at 15.20.15@2x.png";

test("Pi 粘贴 CleanShot 截图时只把问题和图片发给模型", async t => {
  const c = workspace(t);
  process.env.HOME = resolve(".");
  const file = resolve(screenshot);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, png);
  c.model.input.push("image");
  c.replies.push("看到了", "已描述");
  const h = await c.boot();
  h.input("这是什么？" + file);
  await c.until(() => assert.equal(c.requests.length, 1));
  const turn = JSON.stringify(c.requests[0].messages.at(-1));
  assert.match(turn, /这是什么？.*image_url/);
  assert.ok(turn.includes("data:image/png;base64," + data));
  assert.doesNotMatch(turn, /CleanShot/);
  h.input(file);
  await c.until(() => assert.equal(c.requests.length, 2));
  assert.match(JSON.stringify(c.requests[1].messages.at(-1)), /请用中文描述图片内容。.*image_url/);
});

test("CleanShot 截图和 Pi 临时图片按粘贴顺序附上，共用四张上限", t => {
  workspace(t);
  process.env.HOME = resolve("my home");
  const file = join(process.env.HOME, screenshot);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, png);
  const clip = join(tmpdir(), "pi-clipboard-" + randomUUID() + ".png");
  const other = { ...image, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=" };
  writeFileSync(clip, Buffer.from(other.data, "base64"));
  t.after(() => rmSync(clip, { force: true }));
  const text = `"${file}" ${clip} '${file}' ${file.replaceAll(" ", "\\ ")}哪张不同？`;
  const event = { type: "input", source: "interactive", text } as const;
  assert.deepEqual(terminalImages(event), { text: "哪张不同？", images: [image, other, image, image] });
  assert.deepEqual(terminalImages({ ...event, text: "分析截图" + clip }), { text: "分析截图", images: [other] });
  assert.throws(() => terminalImages({ ...event, images: [image] }), /最多附 4 张/);
});

test("只有交互输入中的本机 CleanShot 截图路径可自动附图，禁止目录链接", t => {
  workspace(t);
  process.env.HOME = resolve(".");
  const file = resolve(screenshot);
  const event = { type: "input", source: "interactive", text: file } as const;
  mkdirSync(dirname(dirname(file)), { recursive: true });
  mkdirSync("outside");
  writeFileSync(join("outside", basename(file)), png);
  assert.throws(() => terminalImages(event), /无法读取/);
  symlinkSync(resolve("outside"), dirname(file));
  assert.throws(() => terminalImages(event), /无法读取/);
  for (const source of ["rpc", "extension"] as const)
    assert.deepEqual(terminalImages({ ...event, source }), { text: file, images: [] });
  for (const text of ["/other" + file, "/其他" + file, file + ".bak", file + "/other", file.replace("CleanShot 2026", "private 2026")])
    assert.deepEqual(terminalImages({ ...event, text }), { text, images: [] });
});

test("图片输入有边界，普通聊天不会读取路径，纯文字模型不会悄悄丢图", async t => {
  const c = workspace(t);
  const h = await c.boot();
  writeFileSync("file.png", png);
  h.input("", [{ ...image, mimeType: "image/jpeg" }]);
  h.input("", Array(5).fill(image));
  const large = Buffer.from(png);
  large.writeUInt32BE(99999, 16);
  h.input("", [{ ...image, data: large.toString("base64") }]);
  assert.equal(c.count("sm_events"), 0);
  h.input("", [image]);
  await c.until(() => assert.match(c.log.join(""), /不支持图片/));
  assert.equal(c.requests.length, 0);
  c.replies.push("好");
  h.input("file.png 只是文件名");
  await c.until(() => assert.equal(c.requests.length, 1));
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /image_url/);
});

test("Telegram 管理者的图片直达对话，回看只发当前话题或显式共享的文件", async t => {
  const c = workspace(t, {
    AOA_TELEGRAM: "on", AOA_CHANNELS: "channels.json", TELEGRAM_BOT_TOKEN: "123:stub", AOA_IMAGE_DIR: "shared",
  });
  c.model.input.push("image");
  writeFileSync("channels.json", JSON.stringify({ telegram: { chatIds: ["7", "8"], interestChatId: "7", notify: true } }));
  mkdirSync("shared");
  writeFileSync("shared/示例 图.png", png);
  writeFileSync("secret.png", png);
  symlinkSync("../secret.png", "shared/link.png");
  linkSync("secret.png", "shared/hard.png");
  const original = globalThis.fetch;
  const requests: string[] = [];
  const uploads: FormData[] = [];
  let timeout = false;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (String(url).endsWith("/getFile")) {
      const { file_id } = JSON.parse(String(init.body));
      requests.push(file_id);
      if (file_id === "broken") throw new Error(String(url));
      return Response.json({ ok: true, result: { file_path: "photos/photo.png" } });
    }
    if (String(url).endsWith("/photos/photo.png")) return new Response(png);
    if (String(url).endsWith("/sendPhoto")) {
      uploads.push(init.body as FormData);
      if (timeout) throw new DOMException(String(url), "TimeoutError");
      return Response.json({ ok: true, result: { message_id: 100 } });
    }
    return original(url, init);
  });
  const h = await c.boot();
  await c.until(() => assert.ok(c.polled() > 1));
  let next = 0;
  function send(payload: object, id = 7, mid = next + 1) {
    const message = { message_id: mid, chat: { type: "private", id }, from: { id, is_bot: false }, ...payload };
    c.updates.push({ update_id: ++next, message } as { update_id: number });
  }
  const photo = [
    { file_id: "best", width: 1200, height: 800 },
    { file_id: "too_large", width: 8000, height: 8000 },
    { file_id: "small", width: 400, height: 300 },
  ];
  c.replies.push("看到了", "这是一张图片");
  send({ photo }, 8);
  send({ photo, caption: "/bot new 不要执行" });
  send({ photo, caption: "/bot new 不要执行" }, 7, 2);
  send({ photo, caption: "动态码 123456" });
  send({ photo, reply_to_message: { message_id: 44 } });
  send({ document: { file_id: "doc", mime_type: "image/png" } });
  send({ document: { file_id: "broken", mime_type: "image/png" } });
  await c.until(() => assert.ok(c.sent.includes("这是一张图片")));
  assert.deepEqual(requests, ["best", "doc", "broken"]);
  assert.equal(c.requests.length, 2);
  assert.equal(c.count("sm_sessions WHERE kind='remote'"), 1);
  assert.match(JSON.stringify(c.requests[0].messages.at(-1)), /不要执行.*image_url/);
  assert.doesNotMatch(JSON.stringify(c.db.prepare("SELECT * FROM telegram_intent_audit").all()), /不要执行|123456|iVBOR/);
  assert.doesNotMatch([...c.log, ...c.notices, ...c.sent].join(""), /123:stub|iVBOR|123456/);
  send({ text: "/image list" });
  send({ text: "/image show" });
  send({ text: "/image show ../secret.png" });
  send({ text: "/image show link.png" });
  send({ text: "/image show hard.png" });
  send({ text: "/image show 示例 图.png" });
  await c.until(() => assert.equal(uploads.length, 2));
  send({ text: "/bot new 话题二" });
  send({ text: "/image show 1" });
  await c.until(() => assert.ok(c.sent.some(line => line.includes("找不到这张图片"))));
  assert.ok(c.sent.some(line => /#2.*示例 图.png/s.test(line)));
  assert.equal(uploads.length, 2);
  for (const form of uploads) {
    assert.equal(form.get("chat_id"), "7");
    assert.deepEqual(Buffer.from(await (form.get("photo") as Blob).arrayBuffer()), png);
  }
  assert.doesNotMatch(JSON.stringify(c.db.prepare("SELECT body FROM telegram_events").all()), /iVBOR/);
  assert.match(await h.command("image", "list"), /没有图片.*示例 图/);
  timeout = true;
  send({ text: "/image show 示例 图.png" });
  await c.until(() => assert.ok(c.sent.some(line => line.includes("可能没送到"))));
  assert.equal(uploads.length, 3);
  timeout = false;
  send({ text: "/bot resend" });
  await c.until(() => assert.equal(uploads.length, 4));
  c.replies.push("收到第二话题图片");
  send({ photo });
  await c.until(() => assert.ok(c.sent.includes("收到第二话题图片")));
  const notices = c.sent.filter(line => line.includes("可能没送到")).length;
  timeout = true;
  send({ text: "/image show" });
  await c.until(() => assert.ok(c.sent.filter(line => line.includes("可能没送到")).length > notices));
  assert.equal(uploads.length, 5);
  timeout = false;
  send({ text: "/bot new 话题三" });
  send({ text: "/bot resend" });
  await c.until(() => assert.ok(c.sent.some(line => line.includes("图片已变更或不在当前话题"))), 65);
  assert.equal(uploads.length, 5);
  assert.doesNotMatch(JSON.stringify(c.db.prepare("SELECT body FROM telegram_events").all()), /iVBOR/);
});

test("带空格的家目录路径只在 add 时读取，重启后仍可取回本话题的原图", async t => {
  const c = workspace(t);
  c.model.input.push("image");
  process.env.HOME = resolve(".");
  const file = resolve("my photo.png");
  writeFileSync(file, png);
  let h = await c.boot();
  c.replies.push("文字回答", "已看到图片");
  h.input("这里提到 ~/my photo.png");
  await c.until(() => assert.match(c.log.join(""), /文字回答/));
  assert.doesNotMatch(JSON.stringify(c.requests[0]), /image_url/);
  await h.command("image", 'add "~/my photo.png" 这是什么');
  await c.until(() => assert.match(c.log.join(""), /已看到图片/));
  const last = c.requests[1].messages.findLast(m => m.role === "user");
  assert.match(JSON.stringify(last), /这是什么.*image_url/);
  assert.doesNotMatch(JSON.stringify(last), /my photo/);
  await h.close();
  rmSync(file);
  h = await c.boot();
  await h.command("image", "save");
  const path = c.notices.at(-1)!.split("已保存到 ")[1];
  assert.match(path, /aoa-image-/);
  t.after(() => rmSync(dirname(path), { recursive: true, force: true }));
  assert.deepEqual(readFileSync(path), png);
});

test("超过单轮下载上限的照片留给下一次轮询，下载失败不会泄露 Bot Token", async t => {
  const c = workspace(t, { AOA_TELEGRAM: "on", AOA_CHANNELS: "channels.json", TELEGRAM_BOT_TOKEN: "123:stub" });
  writeFileSync("channels.json", JSON.stringify({ telegram: { chatIds: ["7"], notify: true } }));
  const calls: string[] = [];
  const fetchStub = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/getFile")) {
      calls.push(JSON.parse(String(init.body)).file_id);
      return Response.json({ ok: true, result: { file_path: "photos/bad.png", file_size: 9 } });
    }
    if (url.endsWith("/photos/bad.png")) return new Response(png);
    return fetchStub(url, init);
  });
  await c.boot();
  await c.until(() => assert.ok(c.polled() > 1));
  for (let id = 1; id <= 5; id++) {
    const message = { message_id: id, chat: { type: "private", id: 7 }, from: { id: 7, is_bot: false },
      document: { file_id: "img" + id, mime_type: "image/png" } };
    c.updates.push({ update_id: id, message } as { update_id: number });
  }
  await c.until(() => assert.equal(c.sent.filter(text => text.includes("未收到图片")).length, 5));
  assert.deepEqual(calls, ["img1", "img2", "img3", "img4", "img5"]);
  assert.equal(c.requests.length, 0);
  assert.doesNotMatch(c.sent.join(""), /123:stub/);
});

test("超长截图按文件返回，避免 Telegram 的照片比例限制", () => {
  const tall = Buffer.from(png);
  tall.writeUInt32BE(21, 20);
  const form = photoForm("7", "截图", tall);
  assert.ok(form.get("document") instanceof Blob);
  assert.equal(form.get("photo"), null);
});

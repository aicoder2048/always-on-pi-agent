import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { ExtensionContext, InputEvent } from "@earendil-works/pi-coding-agent";
import { getCapabilities, Image } from "@earendil-works/pi-tui";
import { imageError, maxImageBytes, maxImages, picture, readPicture, type Picture } from "../../runtime/images.ts";

function literal(path: string) {
  return path.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
}

export function terminalImages(event: InputEvent) {
  const attached = event.images ?? [];
  const paths: string[] = [];
  const home = process.env.HOME || homedir();
  const media = join(home, "Library/Application Support/CleanShot/media");
  let text = event.text;
  if (event.source === "interactive" && (text.includes("pi-clipboard-") || text.includes("CleanShot/"))) {
    const pi = literal(join(tmpdir(), "pi-clipboard-")) +
      String.raw`[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.(?:png|jpe?g|webp|gif)(?![\w./-])`;
    const shot = (literal(media) + String.raw`/media_[\w-]+/CleanShot \d{4}-\d\d-\d\d at \d\d\.\d\d\.\d\d(?:@\dx)?\.(?:png|jpe?g)`)
      .replaceAll(" ", "\\\\? ");
    const han = String.raw`\p{Script=Han}，。？！：、；`;
    const pattern = new RegExp(String.raw`(?<!\S)([${han}]*)(?:((?i:${pi}))|(["']?)(${shot})\3(?=$|[\s${han}]))`, "gu");
    text = text.replace(pattern, (_match, question, clipboard, _quote, screenshot) => {
      paths.push(clipboard ?? screenshot.replaceAll("\\ ", " "));
      return question;
    });
  }
  if (attached.length + paths.length > maxImages) throw new Error("每次最多附 4 张图片。");
  const images = attached.map(image => {
    if (image.type !== "image" || typeof image.data !== "string" || image.data.length > Math.ceil(maxImageBytes / 3) * 4)
      throw new Error(imageError);
    const bytes = Buffer.from(image.data, "base64");
    if (bytes.toString("base64") !== image.data) throw new Error(imageError);
    return picture(bytes, image.mimeType);
  });
  for (const path of paths) {
    if (path.startsWith(media + "/")) {
      const dir = dirname(path);
      try {
        if (realpathSync(dir) !== join(realpathSync(home), relative(home, dir))) throw new Error();
      } catch {
        throw new Error("无法读取 CleanShot 截图，请检查文件是否存在且目录不是链接。");
      }
    }
    images.push(readPicture(path, true));
  }
  return { text: images.length ? text.trim() : text, images };
}

export function localImage(path: string) {
  return readPicture(path.startsWith("~/") ? join(process.env.HOME || homedir(), path.slice(2)) : path);
}

export function showPicture(ctx: ExtensionContext, photo: Picture, save: boolean) {
  if (!save && ctx.mode === "tui" && getCapabilities().images) {
    ctx.ui.setWidget("aoa-image", () => new Image(photo.data, photo.mimeType,
      { fallbackColor: text => text }, { maxHeightCells: 14 }));
    return "用 /aoa:image hide 收起，或用 /aoa:image save [编号或文件名] 保存。";
  }
  const dir = mkdtempSync(join(tmpdir(), "aoa-image-"));
  const path = join(dir, photo.mimeType === "image/png" ? "image.png" : "image.jpg");
  writeFileSync(path, Buffer.from(photo.data, "base64"), { flag: "wx", mode: 0o600 });
  ctx.ui.notify("图片副本已保存到 " + path, "info");
}

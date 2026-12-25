import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Picture } from "./sessions/types.ts";
import { getImageDimensions } from "@earendil-works/pi-tui";

export { maxImages, unsupported, type Picture } from "./sessions/types.ts";
export const maxImageBytes = 5 * 1024 * 1024;
export const imageNotice = "图片将发送给模型并保存在本机会话中，请先遮挡敏感信息。";
export const imageError = "图片无效。请使用 5 MiB 以内、每边不超过 8192 像素且总计不超过 1600 万像素的 PNG 或 JPEG。";

export function imageQuestion(text: string, count: number) {
  return "[附图 " + count + " 张] " + (text.trim() || "请用中文描述图片内容。");
}

export function validDimensions(width: number, height: number) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    Math.max(width, height) <= 8192 && width * height <= 16_000_000;
}

export function picture(bytes: Buffer, expected?: string): Picture {
  if (bytes.length > maxImageBytes) throw new Error(imageError);
  const mimeType = bytes.subarray(0, 16).equals(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")) &&
    bytes.subarray(-12).equals(Buffer.from("0000000049454e44ae426082", "hex")) ? "image/png"
    : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes.at(-2) === 255 && bytes.at(-1) === 217
      ? "image/jpeg" : undefined;
  if (!mimeType || (expected !== undefined && expected !== mimeType)) throw new Error(imageError);
  const data = bytes.toString("base64");
  const size = getImageDimensions(data, mimeType);
  if (!size || !validDimensions(size.widthPx, size.heightPx)) throw new Error(imageError);
  return { type: "image", mimeType, data };
}

export function readPicture(path: string, clipboard = false): Picture {
  let bytes: Buffer;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if ((clipboard && stat.uid !== process.getuid?.()) || !stat.isFile() || stat.nlink !== 1 || stat.size > maxImageBytes) throw new Error();
      bytes = Buffer.alloc(stat.size);
      if (readSync(fd, bytes) !== stat.size) throw new Error();
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error("无法读取图片，请检查文件是否存在、不是链接且不超过 5 MiB。");
  }
  return picture(bytes);
}

const publicName = /^(?!\.)[\p{L}\p{N}\p{M} _().-]{1,100}\.(?:png|jpe?g)$/iu;

function sharedDirectory() {
  if (!process.env.AOA_IMAGE_DIR) return;
  const dir = resolve(process.env.AOA_IMAGE_DIR);
  if (!lstatSync(dir).isDirectory()) throw new Error();
  return dir;
}

export type ImageView = { text: string } & ({ photo?: undefined } | { photo: Picture; ref: string });

export function imageView(db: DatabaseSync, session: number | undefined, args: string, prefix: string): ImageView {
  const usage = prefix + "image list · " + prefix + "image show [编号或共享文件名]";
  if (args === "list") {
    const rows = db.prepare(
      "SELECT i.id, i.mime FROM sm_images i JOIN sm_events e ON i.event_id=e.id WHERE e.session_id=? ORDER BY i.id DESC LIMIT 20",
    ).all(session ?? null);
    const lines = rows.map(row => "#" + row.id + " · " + row.mime);
    if (!rows.length) lines.push("当前话题还没有图片。");
    try {
      const dir = sharedDirectory();
      if (dir) {
        const names = readdirSync(dir, { withFileTypes: true }).filter(entry => {
          if (!entry.isFile() || !publicName.test(entry.name)) return false;
          const file = lstatSync(join(dir, entry.name));
          return file.nlink === 1 && file.size <= maxImageBytes;
        });
        lines.push("共享图片", ...names.slice(0, 20).map(entry => entry.name));
      }
    } catch {
      lines.push("共享图片目录不可用。");
    }
    return { text: [...lines, usage].join("\n") };
  }
  const show = /^show(?:\s+(.+))?$/.exec(args);
  if (!show) return { text: usage + "\n" + imageNotice };
  const name = show[1]?.replace(/^"(.+)"$/, "$1");
  if (name && publicName.test(name)) {
    try {
      const dir = sharedDirectory();
      if (dir) return { text: "共享图片 · " + name, ref: name, photo: readPicture(join(dir, name)) };
    } catch {
      return { text: "共享图片不可用，请检查名称、格式和大小。" };
    }
  }
  if (name && !/^#?[1-9]\d{0,14}$/.test(name)) return { text: usage };
  const id = name ? Number(name.replace("#", "")) : null;
  const row = db.prepare(
    "SELECT i.id, i.mime, i.data FROM sm_images i JOIN sm_events e ON i.event_id=e.id WHERE e.session_id=? AND (? IS NULL OR i.id=?) ORDER BY i.id DESC LIMIT 1",
  ).get(session ?? null, id, id);
  if (!row) return { text: "当前话题找不到这张图片。" };
  return { text: "图片 #" + row.id, ref: String(row.id), photo: picture(Buffer.from(row.data as Uint8Array), String(row.mime)) };
}

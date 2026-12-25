import { getImageDimensions } from "@earendil-works/pi-tui";
import { maxImageBytes, picture, validDimensions, type Picture } from "../../runtime/images.ts";

export type TelegramFile = { id: string; mime?: string };

function fitsSize(size: unknown) {
  return size === undefined || (typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= maxImageBytes);
}

export function imageSource(message: { photo?: unknown; document?: unknown }): TelegramFile | null {
  const usable = (obj: unknown): obj is { file_id: string; mime_type?: string; width: number; height: number } => {
    if (!obj || typeof obj !== "object" || !("file_id" in obj)) return false;
    return typeof obj.file_id === "string" && /^[a-zA-Z0-9_-]{1,512}$/.test(obj.file_id) &&
      (!("file_size" in obj) || fitsSize(obj.file_size));
  };
  if (Array.isArray(message.photo) && !message.document) {
    const best = message.photo.filter(usable).filter(p => validDimensions(p.width, p.height))
      .sort((a, b) => b.width * b.height - a.width * a.height)[0];
    return best ? { id: best.file_id } : null;
  }
  const doc = message.document;
  if (!message.photo && usable(doc) && (doc.mime_type === "image/png" || doc.mime_type === "image/jpeg"))
    return { id: doc.file_id, mime: doc.mime_type };
  return null;
}

export async function downloadPicture(
  token: string, source: TelegramFile, signal: AbortSignal,
): Promise<Picture> {
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
  const meta = await fetch("https://api.telegram.org/bot" + token + "/getFile", {
    method: "POST", redirect: "error", signal: timeout,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ file_id: source.id }),
  });
  if (!meta.ok) throw new Error();
  const { ok, result } = await meta.json();
  const path = result?.file_path;
  if (ok !== true || typeof path !== "string" || path.length > 512 ||
      !/^(?:[\w-]+\/)*[\w-]+\.[\w-]+$/.test(path) || !fitsSize(result.file_size)) throw new Error();
  const response = await fetch("https://api.telegram.org/file/bot" + token + "/" + path, {
    redirect: "error", signal: timeout,
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxImageBytes) {
    await response.body?.cancel();
    throw new Error();
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.length) > maxImageBytes) throw new Error();
    chunks.push(chunk);
  }
  if (result.file_size !== undefined && result.file_size !== size) throw new Error();
  return picture(Buffer.concat(chunks), source.mime);
}

export function photoForm(chat: string, caption: string, bytes: Uint8Array) {
  const data = new FormData();
  data.set("chat_id", chat);
  data.set("caption", caption);
  const png = bytes[0] === 137;
  const type = png ? "image/png" : "image/jpeg";
  const size = getImageDimensions(Buffer.from(bytes).toString("base64"), type);
  const asPhoto = size && size.widthPx + size.heightPx <= 10000 &&
    Math.max(size.widthPx, size.heightPx) <= 20 * Math.min(size.widthPx, size.heightPx);
  data.set(asPhoto ? "photo" : "document", new Blob([new Uint8Array(bytes)], { type }),
    png ? "image.png" : "image.jpg");
  return data;
}

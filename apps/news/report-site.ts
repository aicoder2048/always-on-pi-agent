import { published } from "./database/access.ts";
import type { NewsStore } from "./database/access.ts";
import type { PrivateSite } from "../../channels/web/index.ts";

export function reportSite(db: NewsStore, directory: string, ensurePublished?: () => void): PrivateSite {
  return {
    directory,
    published(path) {
      if (path === "/" || path === "/index.html") {
        ensurePublished?.();
        return { name: "index.html", audio: false };
      }
      const match = /^\/(?:([1-9]\d*)\.html|audio\/([1-9]\d*)\.mp3)$/.exec(path);
      const id = Number(match?.[1] ?? match?.[2]);
      if (!Number.isSafeInteger(id) || !published(db, id)) return;
      if (match?.[1]) ensurePublished?.();
      return { name: path.slice(1), audio: !!match?.[2] };
    },
  };
}

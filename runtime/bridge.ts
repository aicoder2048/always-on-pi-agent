import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Card } from "../channels/tui/cards.ts";
import type { openSessionHost } from "./session-host.ts";
import type { statsSnapshot } from "../apps/words/ui/dashboard.ts";
export type Display = Card | string | ReturnType<typeof statsSnapshot>;
export type Host = Awaited<ReturnType<typeof openSessionHost>>;
export type Command = (
  name: string,
  description: string,
  run: (args: string) => Display | void | Promise<Display | void>,
  complete?: (prefix: string) => { value: string; label: string; description?: string }[] | null,
) => void;
export type Bridge = {
  pi: ExtensionAPI;
  unit: "minute" | "day";
  show(content: Display): void;
  paint(): void;
  busy(): boolean;
  report(e: unknown): void;
  getHost(): Pick<Host, "activity" | "model" | "deliver" | "denied"> & {
    round(): Pick<NonNullable<ReturnType<Host["round"]>>, "gradeId" | "words" | "sheet"> | undefined;
    quiz(): Display | void;
    skip(): Display | void;
    back(): Display | void;
    done(): Display | void;
  };
};
export function complete(options: string[], prefix: string) {
  if (options.includes(prefix.trim())) return null;
  const matches = options.filter((value) => value.startsWith(prefix.trimStart()));
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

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
  unit: "minute" | "day";
  show(content: Display): void;
  report(e: unknown): void;
  getHost(): Pick<Host, "activity" | "denied" | "model">;
};
export function complete(options: string[], prefix: string) {
  if (options.includes(prefix.trim())) return null;
  const matches = options.filter((value) => value.startsWith(prefix.trimStart()));
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

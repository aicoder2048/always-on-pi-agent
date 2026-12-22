import type { Card } from "../channels/tui/cards.ts";
import type { openSessionHost } from "./session-host.ts";
/** `{ app, view }` 由该应用的 `render` 画出。 */
export type Display = Card | string | { app: string; view: unknown };
export type Host = Awaited<ReturnType<typeof openSessionHost>>;
export function complete(options: string[], prefix: string) {
  if (options.includes(prefix.trim())) return null;
  const matches = options.filter((value) => value.startsWith(prefix.trimStart()));
  return matches.length ? matches.map((value) => ({ value, label: value })) : null;
}

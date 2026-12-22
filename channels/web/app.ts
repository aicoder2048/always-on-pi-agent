import type { PrivateSite } from "./index.ts";

export type WebAction = {
  action: string;
  objectId: string;
  requestId: string;
  args: Record<string, unknown>;
};

export type WebApp = {
  page: string;
  snapshot(): unknown;
  read?(kind: string, objectId: string): unknown;
  act(input: WebAction): string;
  archive?: PrivateSite;
};

import { readText } from "../../runtime/app-api.ts";

/** 正式目录里应用的显示名称。清单读不出来时用标识。 */
export function appName(id: string): string {
  try {
    return JSON.parse(readText(`apps/${id}/app.json`)).name || id;
  } catch {
    return id;
  }
}

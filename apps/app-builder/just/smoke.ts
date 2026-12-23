import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// 用法 node smoke.ts <标识>。在当前目录的宿主里启动一次应用，不需要模型和网络。
const id = process.argv[2];
process.env["AOA_" + id.toUpperCase()] = "on";

// 宿主代码取自当前目录，不是本文件所在的仓库。
const load = (path: string) => import(pathToFileURL(resolve(path)).href);
const { loadApp }: typeof import("../../../runtime/registry.ts") = await load("runtime/registry.ts");
const { checkApp, openApp }: typeof import("../../../runtime/capabilities.ts") = await load("runtime/capabilities.ts");
const { openDb, transaction }: typeof import("../../../runtime/db.ts") = await load("runtime/db.ts");

const app = loadApp(id);
if (!app) throw new Error(`apps/installed.json 没有登记 ${id}，或缺少 apps/${id}/index.ts`);
checkApp(app);
const db = openDb(":memory:");
const stop = new AbortController();
const running = transaction(db, () => openApp(db, app, stop.signal));
await running.poll();
stop.abort();
await running.close();
db.close();
console.log(id + " 可以启动");
// 应用没清掉的定时器不该拖住验证。
process.exit(0);
